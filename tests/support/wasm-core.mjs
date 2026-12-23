import {createRequire} from "node:module";
import {setRustCore} from "../../web/shared/rust-core.js";

const require = createRequire(import.meta.url);
const core = require(process.env.SCENE_CLIENT_WASM_JS ?? "../../target/contract-wasm/reorsg_client.js");
setRustCore(core);
export default core;
