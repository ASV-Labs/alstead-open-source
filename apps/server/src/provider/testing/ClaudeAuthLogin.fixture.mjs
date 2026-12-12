#!/usr/bin/env node
// Stands in for `claude auth login` / `claude auth logout`. The printed text
// and the `code#state` line handling copy Claude Code 2.1.292's non-TTY
// `auth login` command.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const args = process.argv.slice(2);
NodeFS.appendFileSync(
  process.env.T3_CLAUDE_LOGIN_RECORD,
  JSON.stringify({
    args,
    pid: process.pid,
    browser: process.env.BROWSER,
    configDir: process.env.CLAUDE_CONFIG_DIR,
  }) + "\n",
);

if (args[1] === "logout") {
  process.stdout.write("Successfully logged out from your Anthropic account.\n");
  process.exit(0);
}

if (process.env.T3_CLAUDE_LOGIN_MODE === "broken") {
  process.stderr.write("Login failed: Unable to reach the sign-in service\n");
  process.exit(1);
}

const url =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e" +
  "&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback" +
  "&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference+user%3Asessions%3Aclaude_code+user%3Amcp_servers+user%3Afile_upload+user%3Aplugins" +
  "&code_challenge=Vh0n1QmVpT3a9nI6v3oG2QW7Zc0yR5u8kLbXJdE4sFo&code_challenge_method=S256" +
  "&state=Kx7pQ2rT9wYb3Lm6Nc8Vd1Fg4Hj0Zs5Aq2We7Rt9Uy4";

const input = NodeReadline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const [code, state] = line.trim().split("#");
  if (!code || !state) {
    process.stderr.write("Invalid code. Please make sure the full code was copied.\n");
    return;
  }
  NodeFS.appendFileSync(process.env.T3_CLAUDE_LOGIN_RECORD, JSON.stringify({ code, state }) + "\n");
  if (code === "accepted") {
    process.stdout.write("Login successful.\n");
    process.exit(0);
  }
  process.stdout.write("\n");
  process.stderr.write("Login failed: Request failed with status code 400\n");
  process.exit(1);
});

process.stdout.write("Opening browser to sign in…\n");
process.stdout.write(`If the browser didn't open, visit: ${url}\n`);
process.stdout.write("Paste code here if prompted > ");
