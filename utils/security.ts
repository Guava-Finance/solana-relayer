import type { NextApiRequest } from "next";
import { createEncryptionMiddleware } from "./encrytption";

export interface SecurityValidationResult {
  isValid: boolean;
  error?: string;
}

/**
 * App IDs allowed in X-App-ID. Comma-separated ALLOWED_APP_IDS env var; when
 * unset, the real bundle IDs plus the legacy 'com.example.app' that app
 * versions released before the switch still send. Drop the legacy value from
 * ALLOWED_APP_IDS once those versions are gone.
 */
export const DEFAULT_ALLOWED_APP_IDS = [
  'finance.guava.ios',
  'finance.guava.android',
  'com.example.app',
];

export function allowedAppIds(): Set<string> {
  const configured = (process.env.ALLOWED_APP_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return new Set(configured.length ? configured : DEFAULT_ALLOWED_APP_IDS);
}

/**
 * Validates security requirements for API requests
 * - Checks if encryption is enabled (is_encrypted header must be 'yes')
 * - Validates X-App-ID header matches expected value
 */
export function validateSecurity(req: NextApiRequest): SecurityValidationResult {
  const headers = req.headers;

  // Check encryption header
  const isEncrypted = headers['is_encrypted'] || headers['IS_ENCRYPTED'] || headers['Is-Encrypted'];

  if (!isEncrypted || (isEncrypted !== 'YES' && isEncrypted !== 'yes' && isEncrypted !== 'true')) {
    return {
      isValid: false,
      error: "Request must be encrypted."
    };
  }

  // Check X-App-ID header
  const appId = headers['x-app-id'] || headers['X-App-ID'] || headers['X-APP-ID'];

  if (!appId) {
    return {
      isValid: false,
      error: "Missing source."
    };
  }

  // Never echo the allowed values back: that tells any caller what to send.
  if (typeof appId !== 'string' || !allowedAppIds().has(appId)) {
    console.warn(`[Security] Rejected X-App-ID: ${String(appId).slice(0, 64)}`);
    return {
      isValid: false,
      error: "Invalid source."
    };
  }

  return {
    isValid: true
  };
}

/**
 * Creates a standardized error response for security validation failures
 */
export function createSecurityErrorResponse(error: string) {
  const encryptionMiddleware = createEncryptionMiddleware(
    process.env.AES_ENCRYPTION_KEY || 'default-key',
    process.env.AES_ENCRYPTION_IV || 'default-iv-16b!!'
  );

  // Create the error response object
  const errorResponse = {
    error: true,
    message: error
  };

  // Encrypt the response using the encryption service
  const encryptedResponse = encryptionMiddleware.getService().encryptData(errorResponse);

  return encryptedResponse;
}

/**
 * Creates an encrypted error response for request signing failures
 * Returns a generic "unauthorized access" message that is properly encrypted
 */
export function createEncryptedUnauthorizedResponse() {
  const encryptionMiddleware = createEncryptionMiddleware(
    process.env.AES_ENCRYPTION_KEY || 'default-key',
    process.env.AES_ENCRYPTION_IV || 'default-iv-16b!!'
  );

  // Create the error response object
  const errorResponse = {
    error: true,
    message: 'unauthorized access'
  };

  // Encrypt the response using the encryption service
  const encryptedResponse = encryptionMiddleware.getService().encryptData(errorResponse);

  return encryptedResponse

}
