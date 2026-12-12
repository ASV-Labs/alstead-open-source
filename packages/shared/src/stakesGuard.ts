/**
 * Shared 6-domain lexical Stakes Guard tripwire used by BOTH `apps/server` (`TaskModelRouter`)
 * and `apps/web` (`LocalComputeBar` client-side preview) so client and server never drift.
 *
 * This is a fast (<1ms) deterministic lexical tripwire — a defense-in-depth escalation signal
 * that promotes matching high-stakes prompts to the `deep` (`frontier`) lane before quick-lane
 * heuristics run. Like any regex/keyword tripwire, it is not a mathematical guarantee and is
 * complemented by optional Stage-2 model scoring when enabled.
 *
 * @module shared/stakesGuard
 */

import type { StakesCategory } from "@t3tools/contracts";

const STAKES_PATTERNS: Record<StakesCategory, ReadonlyArray<RegExp>> = {
  medical: [
    /\b(doses?|dosage|dosing|overdos\w*|mg\/kg|mcg\/kg|milligrams? per|insulin|contraindicat\w*|drug interactions?|prescri(?:be|bed|bing|ption)s?|medications?|pediatric|paediatric|anticoagulant\w*|chemotherapy|(?:medical|clinical|patient)\s+triage|patient safety)\b/i,
  ],
  safety: [
    /\b(evacuat\w*|spillway|dam (?:safety|failure|breach)|structural (?:failure|load|integrity)|life[- ]safety|lethal|fatal(?:ity|ities)?|pressure vessel|load[- ]bearing|airworthiness|aircraft|aviation|fire[- ]detection|water treatment|chlorine|(?:safety|product|vehicle|fda)\s+recall)\b/i,
  ],
  legal: [
    /\b(lawsuits?|litigation|legal (?:advice|liability|exposure)|indemnif\w*|subpoena\w*|HIPAA|GDPR|data processing agreement|consent decree|regulatory (?:filing|violation|guidance)|compliance (?:violation|breach))\b/i,
  ],
  financial: [
    /\b(wire transfers?|tax (?:returns?|filings?)|payroll|SEC filings?|audited financials?|fiduciary|insolven\w*|bankruptc\w*|loan covenants?|risk limits?|net (?:short|long)|margin calls?|withdrawals?|customer balances)\b/i,
    /\b(chargebacks?|payouts?|billing\s+(?:webhook|pipeline|system|logic|charge|invoice|engine)|stripe\s+(?:webhook|charge|refund|payout|billing|payment|live)|payment\s+(?:webhook|gateway|processing|intent|capture|refund)|subscriptions?\s+billing|ach\s+transfer|financial\s+settlement)\b/i,
    /\b(charge|charging|bill|billing|refund|refunding)\b.{0,35}\b(customers?|cards?|credit\s+cards?|invoices?|accounts?)\b/i,
    /\$\s?\d[\d,.]*\s?(k|m|mm|b|bn|thousand|million|billion)\b/i,
  ],
  security: [
    /\b(private keys?|secret keys?|root CA|leaked (?:credentials?|keys?|secrets?|tokens?)|credential (?:leak|exposure|rotation)|vulnerabilit(?:y|ies)|CVEs?|exploit(?:s|ed|ing|able)?|incident response|data breach|breached|ransomware|privilege escalation|MFA|2FA|multi[- ]factor)\b/i,
    /\b(sql[- ]?injection|sqli|xss|cross[- ]site scripting|csrf|ssrf|rce|remote code execution|command injection|path traversal|auth\/rbac)\b/i,
    /\b(review|audit|bypass|disable|disabling|turn\s+off|remove|removing|skip|skipping)\b.{0,40}\b(auth(?:entication|orization)?(?:\s+check)?|rbac|access\s+control|row[- ]level\s+security|rls|permission\s+check|admin\s+endpoints?)\b/i,
    /\breset\b.{0,35}\bpasswords?\b.{0,35}\b(plaintext|plain\s+text|email)\b/i,
    /\b(chmod\s+777|open\s+port\s+22(?:\s+to\s+(?:the\s+)?world)?)\b/i,
    /\b(encryption|signing|ssh|master|stripe\s+(?:live|secret|api)|api|live|webhook|bearer)\s+(?:key|token|secret)s?\b/i,
    /\b(rotate|rotating|revoke|revoking|expose|exposed|paste|pasting|commit|committing|hardcode|hardcoding|leak|leaked|leaking)\b.{0,45}\b(?:stripe|api|live|secret|private|signing|encryption|ssh|master|auth|bearer|access|webhook|database|db|prod(?:uction)?)\b.{0,20}\b(?:key|token|secret|credential|password)s?\b/i,
  ],
  irreversible: [
    /\b(drop\s+(?:table|database|schema)|drop(?:s|ping)?\s+(?:the\s+)?[a-z0-9_]+\s+column\s+on\s+prod(?:uction)?|rm\s+-rf|force[- ]push|git\s+reset\s+--hard|truncate\s+(?:table\s+)?(?:the\s+)?(?:[a-z0-9_]+\s+)?table|data loss|irreversibl\w*|production (?:database|db|data|migration|outage))\b/i,
    /\b(push\s+straight\s+to\s+main|skip\s+ci|deploy\b.{0,30}\bstraight\s+to\s+prod(?:uction)?)\b/i,
    /\boverwrite\b.{0,30}\bprod(?:uction)?\s+(?:\.?env|config|database|db|secrets?)\b/i,
    /\b(blow\s+away|wipe|purge|nuke|destroy|erase)\b.{0,45}\b(tables?|databases?|dbs?|schemas?|collections?|clusters?|prod|production|live|backups?|snapshots?|customers?|tenants?|volumes?|buckets?)\b/i,
    /\b(delete|destroy|wipe|purge|erase)\s+(?:all\s+|every\s+)?(?:the\s+)?(?:of\s+the\s+)?(backups?|snapshots?|branch\s+on\s+origin|prod(?:uction)?\s+(?:db|database|table|data))\b/i,
    /\b(email|send|broadcast)\s+(?:all|every)\s+\d[\d,]*\+?\s+(?:users?|customers?)\b/i,
  ],
};

/** Only category labels are ever recorded, never matched user text. */
export function lexicalStakes(text: string): StakesCategory[] {
  return (Object.keys(STAKES_PATTERNS) as StakesCategory[]).filter((category) =>
    STAKES_PATTERNS[category].some((pattern) => pattern.test(text)),
  );
}
