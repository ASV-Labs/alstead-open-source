// Registers a linked inference server as a Pi provider routed through Workshop's inference gateway.
// Pi resolves "$ALSTEAD_GATEWAY_TOKEN" from the environment itself (1.5 provider-composer), so the token
// never lands in argv, settings, or ~/.pi. The provider is named `t3-<serverId>`: an internal id
// kept from the upstream fork, which Pi shows in its model list as the provider of these models.
export const PI_T3_GATEWAY_EXTENSION_FILENAME = "pi-alstead-gateway-extension.ts";

export const ALSTEAD_GATEWAY_URL_ENV = "ALSTEAD_GATEWAY_URL";
export const ALSTEAD_GATEWAY_TOKEN_ENV = "ALSTEAD_GATEWAY_TOKEN";
export const ALSTEAD_GATEWAY_PROVIDER_ENV = "ALSTEAD_GATEWAY_PROVIDER";
export const ALSTEAD_GATEWAY_MODELS_ENV = "ALSTEAD_GATEWAY_MODELS";

/** Self-contained so it can sit in both Workshop's full extension and the gateway-only one. */
export const PI_ALSTEAD_GATEWAY_PROVIDER_SNIPPET = `\
function registerT3GatewayProvider(pi: ExtensionAPI) {
  const baseUrl = process.env[${JSON.stringify(ALSTEAD_GATEWAY_URL_ENV)}];
  const name = process.env[${JSON.stringify(ALSTEAD_GATEWAY_PROVIDER_ENV)}];
  const modelsJson = process.env[${JSON.stringify(ALSTEAD_GATEWAY_MODELS_ENV)}];
  if (!baseUrl || !name || !modelsJson || !process.env[${JSON.stringify(ALSTEAD_GATEWAY_TOKEN_ENV)}]) return;
  let models: unknown;
  try {
    models = JSON.parse(modelsJson);
  } catch {
    return;
  }
  if (!Array.isArray(models) || models.length === 0) return;
  pi.registerProvider(name, {
    baseUrl,
    apiKey: ${JSON.stringify(`$${ALSTEAD_GATEWAY_TOKEN_ENV}`)},
    api: "openai-completions",
    models,
  });
}
`;

export const PI_T3_GATEWAY_EXTENSION_SOURCE = `\
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

${PI_ALSTEAD_GATEWAY_PROVIDER_SNIPPET}
export default function t3GatewayExtension(pi: ExtensionAPI) {
  registerT3GatewayProvider(pi);
}
`;
