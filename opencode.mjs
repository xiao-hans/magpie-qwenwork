// OpenCode 1.x and magpie host entrypoint: export ONLY plugin functions.
// OpenCode 1.x refuses a package whose main exports include non-plugin values.
// OpenCode 2.x loads opencode2.mjs via package.json exports["."].
export {
  QwenWorkDirectPlugin,
  QwenWorkDirectEnterprisePlugin,
  QwenWorkDirectIntlPlugin,
} from "./index.mjs";
