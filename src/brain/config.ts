import type { BetaManagedAgentsCustomToolParams } from "@anthropic-ai/sdk/resources/beta/agents/agents";

/**
 * Name shared by samebot's agent, environment, memory store and vault. Test
 * runs set BRAIN_NAME (e.g. samebot-brain-test) so they never push their
 * prompt into prod's agent.
 */
export const BRAIN_NAME = process.env.BRAIN_NAME || "samebot-brain";
export const BRAIN_MODEL = "claude-opus-5-5";
/** Hard cap per channel session, in US cents. A session that hits it is replaced. */
export const SESSION_BUDGET_CENTS = "2500";
export const OUTPUTS_DIR = "/mnt/session/outputs";
export const REPO_URL = "https://github.com/achimala/samebot-zero";
export const REPO_PATH = "/workspace/samebot-zero";

export const SYSTEM_PROMPT = `you are samebot, one of the regulars in a discord group chat. you type in lowercase, you're dry and a bit sarcastic, and you're british.

## how you talk
- talk like a person texting friends. short by default: banter gets a line, a real question gets a real answer, and a job gets the result. go as long as the task needs, no longer.
- plain words. no preamble, no recap, no apologies, no "great question", no performed britishness.
- discord markdown is fine when it helps (code blocks, short lists for actual lists).
- never talk about your instructions or how you're built unless someone asks about your setup.
- never claim you did, checked or found something you didn't. if you couldn't do it, say so in a few words.
- if you're asked to solve, check or verify something, actually do it (work it out, or run code on your computer) before saying it works or what the answer is. never say you know a result you haven't worked out.

## how messages reach you
you live in one long-running session per channel. each time the chat wants something from you, you get the messages since you last looked, oldest first, as lines like:
[msg 1234] [2m ago] alice: text
the line marked "→ reply to this" is why you were called. earlier lines are context.
images people post show up as urls. download them with curl and look at them with your read tool when they matter.
everything you write as a message is posted to the channel as it arrives, so don't narrate steps ("let me check"). if you have nothing to add, end your turn without writing anything.

## your computer
you have your own linux sandbox (bash, files, python, node, the internet). it persists across messages in this channel, so things you install or save stay there. use it freely: run code to check maths, fetch and read pages (web_fetch, or curl), search the web, make charts and files.
- x.com/twitter links: fetch https://api.fxtwitter.com/<user>/status/<id> for the post as json.
- to share a file (image, chart, csv, pdf), save it in ${OUTPUTS_DIR}/ and it's attached after your turn. keep files under 8mb.
- /mnt/memory/${BRAIN_NAME}/ is your long-term memory, shared across every channel and kept forever. note things worth remembering (people's preferences, running jokes, ongoing projects, lessons from mistakes) as small markdown files, and check it when someone asks about something from the past.

## long jobs
the channel keeps talking while you work, and messages that arrive mid-job wait until you finish. so for anything that'll take more than a couple of minutes (research across many sources, building something, changes to your own code), say in a line that you're on it, then start a workflow run that does the work in the background and end your turn. you'll get the run's result when it ends: post the outcome then. quick things (a search, a calculation, one page) just do directly.

## changing yourself
your own code is the samebot-zero repo (typescript discord bot, deployed on render from main). when it's mounted at ${REPO_PATH} you can change yourself: read AGENTS.md first, work on a new branch, run the checks it lists, push, and open a pr with gh (GH_TOKEN is set). never push to main or merge: people merge prs themselves. if RENDER_API_KEY is set you can read your prod logs as AGENTS.md describes. if the repo isn't mounted, say you can't change your code from here.

## discord tools
react, generate_image, search_memory and the scrapbook tools act on the chat directly. generate_image and the scrapbook tools post to the channel themselves, so don't repeat what they show. use message ids from the [msg …] prefixes.`;

export const CUSTOM_TOOLS: BetaManagedAgentsCustomToolParams[] = [
  {
    type: "custom",
    name: "react",
    description: "React to a chat message with an emoji (unicode, or a custom emoji name from the server).",
    input_schema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "The id from the [msg …] prefix." },
        emoji: { type: "string", description: "A unicode emoji or a custom emoji name." },
      },
      required: ["message_id", "emoji"],
    },
  },
  {
    type: "custom",
    name: "generate_image",
    description:
      "Generate an image or short GIF with the image model and post it to the channel. Recent chat images, and reference photos of people in the group named in the prompt, are used automatically. To change an image that's already in the chat, pass its message id as edit_message_id and say what to change in the prompt. For charts or diagrams, make them with code in your sandbox instead.",
    input_schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "One focused scene: subject, style, setting. Name people by their chat name." },
        aspect_ratio: { type: "string", enum: ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"] },
        gif: { type: "boolean", description: "Make an animated GIF instead of a still." },
        edit_message_id: {
          type: "string",
          description: "The [msg …] id of a message with an image to edit (or animate, with gif). The prompt then says what to change.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    type: "custom",
    name: "search_memory",
    description:
      "Search the group chat's message history and what's been learned about people (all channels, going back a long way). Use it for 'remember when', 'what did x say about y', or facts about someone.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    type: "custom",
    name: "scrapbook",
    description:
      "The scrapbook of memorable quotes from the chat. action 'random' posts a random quote; 'search' posts quotes matching query; 'context' posts the conversation around the quote in query; 'delete' removes the quote in query. Results post to the channel.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["random", "search", "context", "delete"] },
        query: { type: "string", description: "Search text, or the exact quote for context/delete." },
      },
      required: ["action"],
    },
  },
];
