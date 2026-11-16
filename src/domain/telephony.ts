export type SipTransport = 'udp' | 'tcp' | 'tls';
export interface TrunkConfig {
  id: string;
  name: string;
  profile_id: string;
  profile_version: number;
  mode: 'registration' | 'direct';
  transport: SipTransport;
  registrar: string;
  port: number;
  identity: string;
  username: string;
  bind: string;
  advertised: string;
  renewal_seconds: number;
  trusted_ips: string[];
  tls_ca_pem: string;
  diagnostic_number: string;
  enabled: boolean;
}
export interface ProviderProfile {
  id: string;
  product: string;
  version: number;
  mode: TrunkConfig['mode'];
  transports: SipTransport[];
  source: string;
  check_available: boolean;
}
export interface PhoneEdit {
  id: string;
  input: string;
  region: string;
  extension: string;
  trunk_id: string;
  provider_id: string;
  label: string;
  timezone: string;
  speech_language: string;
  report_language: string;
  greeting: string;
  enabled: boolean;
}
export interface PhoneNumber {
  schema_version: number;
  edit: PhoneEdit;
  e164: string;
  validated_at: number;
  observed_at: number | null;
}
export interface CheckSnapshot {
  request_id: string;
  trunk_id: string;
  phase: 'checking' | 'checked' | 'failed' | 'cancelled' | 'expired' | 'saved' | 'save_failed';
  code: string | null;
  duration_ms: number;
  receipt: string | null;
}
export interface TrunkSnapshot {
  config: TrunkConfig;
  checked_at: number;
  credential_present: boolean;
  signaling: boolean;
  media: boolean;
  admission: boolean;
  blockers: string[];
}
export interface TelephonySnapshot {
  revision: number;
  trunks: TrunkSnapshot[];
  numbers: PhoneNumber[];
  checks: CheckSnapshot[];
}
export interface PhoneImportPreview {
  revision: number;
  rows: { row: number; number: PhoneNumber | null; error: string | null }[];
}
export const blankTrunk = (): TrunkConfig => ({
  id: crypto.randomUUID(),
  name: '',
  profile_id: 'easybell-sip-trunk',
  profile_version: 1,
  mode: 'registration',
  transport: 'udp',
  registrar: '',
  port: 5060,
  identity: '',
  username: '',
  bind: '0.0.0.0:5060',
  advertised: '',
  renewal_seconds: 300,
  trusted_ips: [],
  tls_ca_pem: '',
  diagnostic_number: '',
  enabled: true,
});
export const blankPhone = (): PhoneEdit => ({
  id: crypto.randomUUID(),
  input: '',
  region: '',
  extension: '',
  trunk_id: '',
  provider_id: '',
  label: '',
  timezone: '',
  speech_language: 'multi',
  report_language: 'en',
  greeting: '',
  enabled: false,
});
