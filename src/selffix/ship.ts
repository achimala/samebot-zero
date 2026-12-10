import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ButtonInteraction,
  type Client,
  type Interaction,
  MessageFlags,
  type Message,
} from "discord.js";
import type { Logger } from "pino";
import type { FixStore } from "./fix-store";
import { REPO, type GitHub, type PullRequest } from "./github";
import type { SelfFixJobs } from "./jobs";

export interface ShipDeps {
  discord: Client;
  /** Null when GITHUB_TOKEN isn't set: nothing can be posted or merged. */
  github: GitHub | null;
  store: FixStore;
  jobs: SelfFixJobs;
  /** Discord user ids allowed to merge and revert (APPROVER_IDS). */
  approverIds: ReadonlySet<string>;
  /** The commit this instance runs (RENDER_GIT_COMMIT on Render). */
  deployedCommit?: string;
  logger: Logger;
}

export interface PostFixInput {
  pr_number?: unknown;
  summary?: unknown;
  clip?: unknown;
  diagram?: unknown;
}

const PREFIX = "selffix";
/** How long a Request changes click waits for the clicker's message. */
const FEEDBACK_WINDOW_MS = 30 * 60_000;
const MAX_ATTACHMENT_BYTES = 9 * 1024 * 1024;

/**
 * Approving and shipping self-fixes from Discord. The job posts its PR with
 * post_fix; the buttons on that post are handled here, in plain code: only
 * APPROVER_IDS can merge or revert, and only a PR whose checks passed is
 * merged. Render deploys main, and the new instance says it's back in the
 * fix's thread with a Revert button.
 */
export class FixShipping {
  /** Request changes clicks waiting for the clicker's next message, by thread. */
  private readonly awaitingFeedback = new Map<string, { userId: string; pr: number; until: number }>();

  constructor(private readonly deps: ShipDeps) {}

  /** The post_fix tool: posts the PR in the job's thread for approval. */
  async postFix(threadId: string, input: PostFixInput): Promise<string> {
    const { github, jobs, store, discord } = this.deps;
    if (!github) {
      return "can't post a fix for approval: GITHUB_TOKEN isn't set";
    }
    if (!(await jobs.isJobThread(threadId))) {
      return "post_fix only works in a self-fix job's thread";
    }
    const number = Number(input.pr_number);
    if (!Number.isInteger(number) || number <= 0) {
      return "pr_number must be the PR's number";
    }
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary) {
      return "write a short summary of the fix in summary";
    }
    const pull = await github.getPull(number).catch((error: unknown) => error as Error);
    if (pull instanceof Error) {
      return `couldn't read PR #${number}: ${pull.message}`;
    }
    if (pull.state !== "open" || pull.merged) {
      return `PR #${number} isn't open`;
    }
    const notShippable = whyNotShippable(pull);
    if (notShippable) {
      return `PR #${number} ${notShippable}`;
    }

    // The clip and diagram come from the PR's branch, so what's shown is what was committed.
    const files: AttachmentBuilder[] = [];
    const problems: string[] = [];
    for (const path of [input.clip, input.diagram]) {
      if (typeof path !== "string" || !path) {
        continue;
      }
      try {
        const data = await github.getFile(path.replace(/^\/+/, ""), pull.head.sha);
        if (data.length > MAX_ATTACHMENT_BYTES) {
          problems.push(`${path} is too big to attach (${(data.length / 1e6).toFixed(1)}MB)`);
          continue;
        }
        files.push(new AttachmentBuilder(data, { name: path.split("/").pop() ?? "file" }));
      } catch (error) {
        problems.push(`couldn't fetch ${path} from ${pull.head.ref}: ${(error as Error).message}`);
      }
    }

    const channel = await discord.channels.fetch(threadId);
    if (!channel?.isSendable()) {
      return "couldn't post in the thread";
    }
    const message = await channel.send({
      content: `**${pull.title}** · [#${number}](<${pull.html_url}>)\n${summary.slice(0, 1500)}`,
      files,
      components: [proposalRow(number)],
    });
    const previous = await store.get(number);
    // A revised post replaces the old one: only the newest has live buttons.
    if (previous?.messageId && previous.threadId === threadId && "messages" in channel) {
      const old = await channel.messages.fetch(previous.messageId).catch(() => null);
      await old?.edit({ components: [proposalRow(number, true)] }).catch(() => undefined);
    }
    await store.put({
      ...previous,
      pr: number,
      threadId,
      title: pull.title,
      url: pull.html_url,
      messageId: message.id,
      state: "proposed",
      updatedAt: new Date().toISOString(),
    });
    this.deps.logger.info({ pr: number, threadId }, "Posted a self-fix for approval");
    return [
      `posted PR #${number} in the thread with Merge and Request changes buttons. an approver merges it; you don't.`,
      ...problems,
    ].join("\n");
  }

  /** Routes this feature's buttons; returns whether it handled the interaction. */
  handle(interaction: Interaction): boolean {
    if (!interaction.isButton() || !interaction.customId.startsWith(`${PREFIX}:`)) {
      return false;
    }
    const [, action, prText] = interaction.customId.split(":");
    const pr = Number(prText);
    const run =
      action === "merge"
        ? this.onMerge(interaction, pr)
        : action === "changes"
          ? this.onRequestChanges(interaction, pr)
          : action === "revert"
            ? this.onRevert(interaction, pr)
            : interaction.reply({ content: "unknown button", flags: MessageFlags.Ephemeral });
    void Promise.resolve(run).catch(async (error: unknown) => {
      this.deps.logger.error({ err: error, customId: interaction.customId }, "Self-fix button failed");
      const content = `-# that didn't work: ${(error as Error).message}`.slice(0, 1900);
      try {
        if (interaction.deferred) {
          await interaction.editReply(content);
        } else if (interaction.replied) {
          await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        } else {
          await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        }
      } catch {
        // the interaction expired; the error is logged
      }
    });
    return true;
  }

  /**
   * If this message answers a Request changes click in its thread, passes it
   * to the job and returns true.
   */
  async takeFeedback(message: Message): Promise<boolean> {
    const waiting = this.awaitingFeedback.get(message.channelId);
    if (!waiting || waiting.userId !== message.author.id) {
      return false;
    }
    this.awaitingFeedback.delete(message.channelId);
    if (Date.now() > waiting.until) {
      return false;
    }
    await message.react("👀").catch(() => undefined);
    await this.deps.jobs.forward(
      message,
      `changes requested on PR #${waiting.pr}. update the same branch, rerun the checks and recordings, then post_fix again:`,
    );
    return true;
  }

  /** On startup: say "back on <sha>" in the thread of each merged fix this deploy includes. */
  async announceDeploy() {
    const { github, store, deployedCommit, logger } = this.deps;
    if (!github || !deployedCommit) {
      return;
    }
    const merged = await store.merged().catch((error: unknown) => {
      logger.warn({ err: error }, "Couldn't read self-fixes");
      return [];
    });
    for (const record of merged) {
      if (!record.mergeSha) {
        continue;
      }
      const included = await github.contains(deployedCommit, record.mergeSha).catch(() => false);
      if (!included) {
        continue;
      }
      try {
        const channel = await this.deps.discord.channels.fetch(record.threadId);
        if (!channel?.isSendable()) {
          continue;
        }
        const message = await channel.send({
          content: `back on \`${deployedCommit.slice(0, 7)}\` with #${record.pr}. if it's worse, revert it:`,
          components: [revertRow(record.pr)],
        });
        await store.put({ ...record, state: "deployed", deployedMessageId: message.id, updatedAt: new Date().toISOString() });
        logger.info({ pr: record.pr, commit: deployedCommit }, "Announced a deployed self-fix");
      } catch (error) {
        logger.warn({ err: error, pr: record.pr }, "Couldn't announce a deployed self-fix");
      }
    }
  }

  private isApprover(userId: string) {
    return this.deps.approverIds.has(userId);
  }

  private async onMerge(interaction: ButtonInteraction, pr: number) {
    if (!this.isApprover(interaction.user.id)) {
      await interaction.reply({ content: "only approvers can merge (APPROVER_IDS)", flags: MessageFlags.Ephemeral });
      return;
    }
    const github = this.requireGitHub();
    await interaction.deferReply();
    const pull = await github.getPull(pr);
    if (pull.merged) {
      await interaction.editReply(`#${pr} is already merged`);
      return;
    }
    if (pull.state !== "open") {
      await interaction.editReply(`#${pr} is closed`);
      return;
    }
    const notShippable = whyNotShippable(pull);
    if (notShippable) {
      await interaction.editReply(`not merging #${pr}: it ${notShippable}`);
      return;
    }
    const checks = await github.checks(pull.head.sha);
    if (checks.state !== "passed") {
      const why = {
        none: "no checks have run on it",
        pending: "its checks are still running",
        failed: "its checks didn't pass",
      }[checks.state];
      await interaction.editReply(
        `not merging #${pr}: ${why}.${checks.lines.length ? `\n${checks.lines.map((line) => `-# ${line}`).join("\n")}` : ""}`,
      );
      return;
    }
    // Merging at the checked sha means a push after the checks can't sneak in.
    const mergeSha = await github.merge(pr, pull.head.sha, pull.title);
    const who = interaction.user.username;
    const previous = await this.deps.store.get(pr);
    await this.deps.store.put({
      threadId: interaction.channelId,
      title: pull.title,
      url: pull.html_url,
      ...previous,
      pr,
      state: "merged",
      mergeSha,
      mergedBy: who,
      updatedAt: new Date().toISOString(),
    });
    this.awaitingFeedback.delete(interaction.channelId);
    await interaction.message.edit({ components: [proposalRow(pr, true)] }).catch(() => undefined);
    await interaction.editReply(
      `${who} merged #${pr} as \`${mergeSha.slice(0, 7)}\` (checks: ${checks.lines.length} passed). render is deploying it; i'll say here when i'm back.`,
    );
    this.deps.logger.info({ pr, mergeSha, by: who }, "Merged a self-fix");
  }

  private async onRequestChanges(interaction: ButtonInteraction, pr: number) {
    this.awaitingFeedback.set(interaction.channelId, {
      userId: interaction.user.id,
      pr,
      until: Date.now() + FEEDBACK_WINDOW_MS,
    });
    await interaction.reply({
      content: `say what to change in this thread. your next message here goes to the job working on #${pr}.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async onRevert(interaction: ButtonInteraction, pr: number) {
    if (!this.isApprover(interaction.user.id)) {
      await interaction.reply({ content: "only approvers can revert (APPROVER_IDS)", flags: MessageFlags.Ephemeral });
      return;
    }
    const github = this.requireGitHub();
    const record = await this.deps.store.get(pr);
    if (!record?.mergeSha) {
      await interaction.reply({ content: `no merge of #${pr} on record`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (record.state === "reverted") {
      await interaction.reply({ content: `#${pr} is already reverted${record.revertPr ? ` (#${record.revertPr})` : ""}`, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply();
    let revert;
    try {
      revert = await github.openRevert(record.mergeSha, `${record.title} (#${pr})`);
    } catch (error) {
      // Main moved on: hand the revert to the job, as a PR like any other fix.
      await interaction.editReply(`${(error as Error).message}. asking the job to open a revert PR instead.`);
      await this.deps.jobs.tell(
        interaction.channelId,
        `${interaction.user.username} pressed Revert on PR #${pr} (merged as ${record.mergeSha}), but main has moved on. revert that commit on a new branch with git revert, run the checks, open a PR and post_fix it.`,
      );
      return;
    }
    // The revert restores the tree from before the fix, which already ran in
    // prod, so it doesn't wait for checks.
    const mergeSha = await github.merge(revert.number, revert.head.sha, revert.title);
    await this.deps.store.put({ ...record, state: "reverted", revertPr: revert.number, updatedAt: new Date().toISOString() });
    await interaction.message.edit({ components: [revertRow(pr, true)] }).catch(() => undefined);
    await interaction.editReply(
      `${interaction.user.username} reverted #${pr} with [#${revert.number}](<${revert.html_url}>), merged as \`${mergeSha.slice(0, 7)}\`. render is deploying it.`,
    );
    this.deps.logger.info({ pr, revertPr: revert.number, mergeSha }, "Reverted a self-fix");
  }

  private requireGitHub(): GitHub {
    if (!this.deps.github) {
      throw new Error("GITHUB_TOKEN isn't set");
    }
    return this.deps.github;
  }
}

/** Only samebot's own branches in this repo, into main, go through the buttons. */
export function whyNotShippable(pull: PullRequest): string | null {
  if (pull.base.ref !== "main") {
    return `targets ${pull.base.ref}, not main`;
  }
  if (pull.head.repo?.full_name !== REPO) {
    return "comes from a fork";
  }
  if (!pull.head.ref.startsWith("samebot/")) {
    return `is from ${pull.head.ref}, not a samebot/ branch`;
  }
  return null;
}

export function proposalRow(pr: number, disabled = false) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}:merge:${pr}`).setLabel("Merge").setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:changes:${pr}`)
      .setLabel("Request changes")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
}

export function revertRow(pr: number, disabled = false) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}:revert:${pr}`).setLabel("Revert").setStyle(ButtonStyle.Danger).setDisabled(disabled),
  );
}

