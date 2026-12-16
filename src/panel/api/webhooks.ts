import { z } from "zod";
import { ApiError, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  listWebhookEndpoints,
  listWebhookTriggers,
  rotateWebhookSecret,
  setWebhookEnabled,
  type WebhookAdminError,
  type WebhookSecretResult,
} from "../../webhooks/inbound";
import type {
  DeleteWebhookEndpointResponse,
  SetWebhookEnabledRequest,
  SetWebhookEnabledResponse,
  WebhookSecretResponse,
  WebhooksResponse,
} from "./types";

// Inbound webhook trigger management (`/panel/api/webhooks*`, issue #7):
// list endpoints/candidates, create (one-time secret reveal), rotate
// (one-time secret reveal), enable/disable, delete. Every route requires a
// session + CSRF (router). The plaintext secret appears ONLY in the create
// and rotate responses; it is never logged, audited, stored, or returned by
// any GET/debug endpoint.

const createSchema = z.strictObject({
  projectId: z.string().min(1).max(200),
  triggerName: z.string().min(1).max(200),
});

const enabledSchema = z.strictObject({
  enabled: z.boolean(),
});

const emptySchema = z.strictObject({});

function adminError(error: WebhookAdminError): never {
  switch (error) {
    case "pepper_unconfigured":
      throw new ApiError(503, "hub_secrets_unconfigured", "hub secrets are not configured");
    case "trigger_not_found":
      throw notFound("webhook trigger not found");
    case "endpoint_exists":
      throw new ApiError(409, "endpoint_exists", "this trigger already has a webhook endpoint");
    case "endpoint_not_found":
      throw notFound("webhook endpoint not found");
  }
}

function requireSecret(result: WebhookSecretResult): {
  endpoint: WebhookSecretResponse["endpoint"];
  secret: string;
} {
  if (!result.ok) adminError(result.error);
  return { endpoint: result.endpoint, secret: result.secret };
}

export function handleListWebhooks(ac: PanelApiContext): Response {
  const body: WebhooksResponse = {
    endpoints: listWebhookEndpoints(ac.ctx),
    triggers: listWebhookTriggers(ac.ctx),
  };
  return jsonResponse(body);
}

export async function handleCreateWebhook(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const input = parseWith(createSchema, rawBody);
  const created = await createWebhookEndpoint(ac.ctx, {
    projectId: input.projectId,
    triggerName: input.triggerName,
    actor: ac.username,
  });
  const body: WebhookSecretResponse = requireSecret(created);
  return jsonResponse(body, 201);
}

export async function handleRotateWebhook(
  ac: PanelApiContext,
  endpointId: string,
  rawBody: unknown,
): Promise<Response> {
  parseWith(emptySchema, rawBody);
  const rotated = await rotateWebhookSecret(ac.ctx, endpointId, ac.username);
  const body: WebhookSecretResponse = requireSecret(rotated);
  return jsonResponse(body);
}

export function handleSetWebhookEnabled(
  ac: PanelApiContext,
  endpointId: string,
  rawBody: unknown,
): Response {
  const input = parseWith(enabledSchema, rawBody) as SetWebhookEnabledRequest;
  const endpoint = setWebhookEnabled(ac.ctx, endpointId, input.enabled, ac.username);
  if (endpoint === undefined) throw notFound("webhook endpoint not found");
  const body: SetWebhookEnabledResponse = { ok: true, endpoint };
  return jsonResponse(body);
}

export function handleDeleteWebhook(
  ac: PanelApiContext,
  endpointId: string,
  rawBody: unknown,
): Response {
  parseWith(emptySchema, rawBody);
  if (!deleteWebhookEndpoint(ac.ctx, endpointId, ac.username)) {
    throw notFound("webhook endpoint not found");
  }
  const body: DeleteWebhookEndpointResponse = { ok: true, endpointId };
  return jsonResponse(body);
}
