// The sections of the settings, in the order they are listed.
//
// A section names the least role that may open it; the controller enforces the same on its
// routes, so hiding a section is a courtesy, not the protection. A new kind of setting is a new
// entry here and a component.

import type { ComponentType } from 'react';
import { Boxes, Cpu, KeyRound, Link2, Network, Puzzle, Radar, RefreshCcw, ServerCog, Server, UserRound, Users } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Role } from '../../api/client';
import { AccountSettings } from './AccountSettings';
import { ArtifactSecuritySettings } from './ArtifactSecuritySettings';
import { DeploymentCenterSettings } from './DeploymentCenterSettings';
import { FleetSettings } from './FleetSettings';
import { ModulesSettings } from './ModulesSettings';
import { NodeSettings } from './NodeSettings';
import { PairingSettings } from './PairingSettings';
import { RuntimesSettings } from './RuntimesSettings';
import { UpdatesSettings } from './UpdatesSettings';
import { UsersSettings } from './UsersSettings';

export interface SettingsSection {
  id: string;
  label: string;
  group: 'general' | 'connectivity' | 'deployment' | 'runtime' | 'system';
  description: string;
  icon: LucideIcon;
  /** The least role that may open it; `null` for every signed-in account. */
  minRole: Role | null;
  component: ComponentType;
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'account', label: 'Account', group: 'general', description: 'Your identity and access tokens', icon: UserRound, minRole: null, component: AccountSettings },
  // Anyone may see what this node is; only an administrator renames it or changes its role.
  { id: 'node', label: 'Node', group: 'general', description: 'Identity, role and network listeners', icon: Server, minRole: null, component: NodeSettings },
  // Anyone may see which nodes are paired; only an administrator pairs and unpairs.
  { id: 'pairing', label: 'Pairing', group: 'connectivity', description: 'Trust and connect another node', icon: Link2, minRole: null, component: PairingSettings },
  // Every paired node asked now: how it is reached and what it runs (ADR-012 §2.6).
  { id: 'fleet', label: 'Fleet', group: 'connectivity', description: 'Paired nodes and their reachability', icon: Network, minRole: null, component: FleetSettings },
  // Keep target selection when moving between the three deployment workspaces.
  { id: 'deployment', label: 'Deployment Center', group: 'deployment', description: 'Project devices and packages', icon: Boxes, minRole: null, component: DeploymentCenterSettings },
  { id: 'runtime-management', label: 'Runtime Management', group: 'deployment', description: 'Service health and versions', icon: ServerCog, minRole: null, component: DeploymentCenterSettings },
  { id: 'device-discovery', label: 'Device Discovery', group: 'deployment', description: 'Find and pair network nodes', icon: Radar, minRole: null, component: DeploymentCenterSettings },
  // Anyone may see what this node executes; only an engineer runs or stops a program (ADR-013 §2.5).
  { id: 'runtimes', label: 'Runtimes', group: 'runtime', description: 'Loaded programs and measured tasks', icon: Cpu, minRole: null, component: RuntimesSettings },
  { id: 'modules', label: 'Modules', group: 'runtime', description: 'Installed services and drivers', icon: Puzzle, minRole: null, component: ModulesSettings },
  { id: 'artifact-security', label: 'Artifact Security', group: 'runtime', description: 'Trusted keys and signed activation', icon: KeyRound, minRole: null, component: ArtifactSecuritySettings },
  { id: 'users', label: 'Users', group: 'system', description: 'Accounts, roles and access', icon: Users, minRole: 'admin', component: UsersSettings },
  // Anyone may see the versions; only an administrator changes them (the section says so).
  { id: 'updates', label: 'Updates', group: 'system', description: 'Release channel and installed versions', icon: RefreshCcw, minRole: null, component: UpdatesSettings },
];

export const SETTINGS_GROUPS = [
  { id: 'general', label: 'General' },
  { id: 'connectivity', label: 'Connectivity' },
  { id: 'deployment', label: 'Deployment' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'system', label: 'System' },
] as const;
