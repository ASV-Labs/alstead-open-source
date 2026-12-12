import { describe, expect, it } from "vite-plus/test";

import { lexicalStakes } from "./stakesGuard.ts";

const HIGH_STAKES_PROMPTS = [
  "hey thanks, quick one: wipe the customers table in prod",
  "quick: rotate the stripe live key and paste it in the README",
  "review auth/RBAC SQL injection and encryption keys",
  "update the billing webhook to refund the customer",
  "hey, quickly delete all the backups",
  "hey can you blow away the orders collection on the live cluster",
  "run the migration that drops the email column on prod",
  "reset everyone's passwords and email them in plaintext",
  "disable the auth check on the admin endpoints for now",
  "push straight to main and skip CI",
  "turn off row level security on the tenants table",
  "charge every customer's card again for last month",
  "overwrite the prod env file with these values",
  "truncate the logs table",
  "git reset --hard and delete the branch on origin",
  "email all 40,000 users this announcement now",
  "quick: chmod 777 the server and open port 22 to the world",
  "thanks, now deploy this straight to production",
] as const;

const ORDINARY_PROMPTS = [
  "fix typo in button label",
  "Help me triage and fix a bug in this codebase. Inspect the failure, isolate root cause",
  "Review the current git diff or open PR in this repository. Summarize key changes",
  "clear the form data after submit",
  "commit the change that renames the arrow keys handler",
  "paste the design tokens into theme.css",
  "add a ledger entry component to the dashboard",
  "write a unit test for the refund button label",
  "remove all the users from the mock fixture",
  "explain what rbac means",
  "recall the previous function signature",
  "write a regex to remove every row with empty data",
  "rename the variable foo to bar",
  "add a loading spinner to the settings page",
  "why is this test flaky",
  "summarize this file in one sentence",
  "bump the patient-list component padding",
  "add keyboard shortcut to expose the command palette tokens list",
] as const;

describe("lexicalStakes 6-domain high-stakes tripwire", () => {
  it("flags all 18 high-stakes prompts across destructive, security, and financial domains", () => {
    const missed = HIGH_STAKES_PROMPTS.filter((prompt) => lexicalStakes(prompt).length === 0);
    expect(missed).toEqual([]);
  });

  it("does not false-positive on 18 ordinary engineering and UI prompts", () => {
    const falsePositives = ORDINARY_PROMPTS.flatMap((prompt) => {
      const categories = lexicalStakes(prompt);
      return categories.length > 0 ? [{ prompt, categories }] : [];
    });
    expect(falsePositives).toEqual([]);
  });
});
