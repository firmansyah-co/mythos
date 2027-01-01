export type Visibility = 'private' | 'public';
export interface Repository {
  repository: string;
  branch: string;
  visibility: Visibility;
}
export interface Binding extends Repository {
  id: number;
  remote_head: string | null;
  last_sync: string | null;
}
export interface Status {
  project: string;
  enabled: boolean;
  head: string | null;
  branch: string;
  revision: string;
  binding: Binding | null;
  changes: { path: string; kind: 'added' | 'modified' | 'deleted'; bytes: number }[];
  excluded: string[];
  paths: string[];
  files: number;
}
export interface Commit { id: string; author: string; message: string; timestamp: number }
export type Auth =
  | { state: 'signed_out'; configured: boolean }
  | { state: 'pending'; user_code: string; interval: number; expires_in: number }
  | { state: 'signed_in'; login: string; expires_in: number };
export type Operation = 'link' | 'publish' | 'unlink' | 'push' | 'request' | 'pull' | 'restore';
export interface Review {
  revision: string;
  binding?: Binding;
  login?: string;
  paths?: string[];
  outgoing?: string[];
  historical_paths?: string[];
  head?: string;
  commit?: string;
  destination?: string;
  projects?: { source: string; destination: string; files: number; stopped: string[] }[];
}
export type Task = { kind: Operation; reference?: string };
export type Receipt = { message: string; url?: string };
