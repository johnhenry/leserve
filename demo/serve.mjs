import serve from "../serve.mjs";
import { join } from "path";
const dir = import.meta.dirname;
const HANDLER_LOCATION = "./_serve.mjs";
const EXPORT = "default";
const PORT = 8080;
const handler = await import(join(dir, HANDLER_LOCATION)).then(
  (module) => module[EXPORT]
);
serve({ port: PORT }, handler);
console.log(`Listening on port ${PORT}`);
