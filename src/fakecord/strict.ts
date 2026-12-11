/**
 * Request-body shapes for the parts of the Managed Agents API that fakecord
 * fakes strictly. The real API rejects fields it doesn't know ("Failed to
 * parse request body: unknown field ..."), so the fake does too; otherwise a
 * call that prod rejects passes every test run.
 *
 * Copied by hand from the SDK's types: CredentialCreateParams and
 * CredentialUpdateParams in @anthropic-ai/sdk/resources/beta/vaults/credentials.
 */
export interface Shape {
  /** Fields the request may have, with the shape of each object-valued one (true: any value). */
  fields: Record<string, Shape | true>;
  required?: string[];
}

const networking: Shape = { fields: { type: true, allowed_hosts: true }, required: ["type"] };
const injectionLocation: Shape = { fields: { header: true, body: true } };

export const CREDENTIAL_CREATE: Shape = {
  fields: {
    display_name: true,
    metadata: true,
    auth: {
      fields: { type: true, secret_name: true, secret_value: true, networking, injection_location: injectionLocation },
      required: ["type", "secret_name", "secret_value"],
    },
  },
  required: ["auth"],
};

export const CREDENTIAL_UPDATE: Shape = {
  fields: {
    display_name: true,
    metadata: true,
    // An update can't change the secret's name.
    auth: { fields: { type: true, secret_value: true, networking, injection_location: injectionLocation }, required: ["type"] },
  },
};

export const VAULT_CREATE: Shape = { fields: { display_name: true, metadata: true }, required: ["display_name"] };

/** The API's error message for a body that doesn't fit `shape`, or null if it fits. */
export function bodyError(body: unknown, shape: Shape, at = ""): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return `Failed to parse request body: ${at || "body"} must be an object`;
  }
  const fields = body as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    const field = shape.fields[key];
    if (!field) {
      return `Failed to parse request body: unknown field "${key}"`;
    }
    if (field !== true && fields[key] !== null && fields[key] !== undefined) {
      const error = bodyError(fields[key], field, `${at}${key}.`);
      if (error) {
        return error;
      }
    }
  }
  for (const key of shape.required ?? []) {
    if (fields[key] === undefined) {
      return `Failed to parse request body: missing field "${at}${key}"`;
    }
  }
  return null;
}
