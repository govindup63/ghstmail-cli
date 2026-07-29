/** Wire shapes returned by https://api.ghstmail.space/v1 */

export interface Alias {
  object: "alias";
  id: string;
  address: string;
  label: string | null;
  active: boolean;
  expires_at: string | null;
  emails_received: number;
  emails_forwarded: number;
  created_at: string;
  updated_at: string;
}

export interface Filter {
  object: "filter";
  id: string;
  domain: string;
  action: "block" | "allow";
  alias_id: string | null;
  created_at: string;
}

export interface Account {
  object: "account";
  id: string;
  email: string;
  mail_domain: string;
  created_at: string;
  aliases: { total: number; active: number };
  usage: { emails_received: number; emails_forwarded: number };
  key: { id: string; scopes: string[] };
}

export interface ApiKey {
  object: "api_key";
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface Message {
  object: "message";
  id: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  status: "sent";
  accepted: string[];
  rejected: string[];
  quota: {
    per_hour: { used: number; limit: number };
    per_day: { used: number; limit: number };
  };
  sent_at: string;
}

export interface ListResponse<T> {
  object: "list";
  data: T[];
  has_more: boolean;
}

/** The uniform error envelope every endpoint uses, except the device token one. */
export interface ApiErrorEnvelope {
  error: {
    type: string;
    code: string;
    message: string;
    param?: string;
  };
  request_id: string;
}

/** RFC 8628 device authorization. */
export interface DeviceSession {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface DeviceToken {
  access_token: string;
  token_type: "Bearer";
  scope: string;
  key_id: string;
}

export interface StoredProfile {
  key: string;
  api_url?: string | undefined;
  created_at?: string;
}

export interface Credentials {
  profiles: Record<string, StoredProfile>;
}

export type Flags = Record<string, string | boolean | undefined>;

export interface CommandContext {
  flags: Flags;
  positional: string[];
}
