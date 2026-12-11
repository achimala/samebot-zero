// Retain Render's existing entrypoint and forward shutdown to the worker.
import { spawn } from "node:child_process";
import { dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import ffmpeg from "@ffmpeg-installer/ffmpeg";

const binary = fileURLToPath(new URL("./samebot", import.meta.url));
const child = spawn(binary, [], {
  stdio: "inherit",
  env: { ...process.env, PATH: dirname(ffmpeg.path) + delimiter + process.env.PATH },
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("exit", code => process.exit(code ?? 1));
