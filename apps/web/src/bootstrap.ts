import { showBootError } from "./lib/bootError";
import { startEmbedHost } from "./hostAppearance";

// Before the router reads the URL and the theme is applied: a framing host's
// look and its URL parameter are settled here.
startEmbedHost();

// Bundled dev can move UI code into shared chunks. Load it only after this
// entry runs the React refresh preamble, and catch failures before React mounts.
void import("./main").then(({ startup }) => startup).catch(showBootError);
