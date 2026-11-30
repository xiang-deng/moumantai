import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { AppRowConfig } from '../app/config.ts'

export const appInstallSchema = z.object({
  appId: z.string(),
  packageName: z.string(),
  /** Absolute directory of the installed package; `drizzle/` and assets live under it. */
  packageDir: z.string(),
  version: z.string(),
  displayName: z.string(),
  description: z.string(),
  icon: z.string(),
  color: z.string(),
  sourceKind: z.enum(['local', 'git', 'registry']),
  source: z.string(),
  /** `file://` URL of the built artifact currently named by the loader row. */
  artifact: z.string(),
  artifactHash: z.string(),
  manifestDigest: z.string(),
  /** Hash of the Drizzle journal, not of the database bytes. */
  dbSchemaHash: z.string(),
  /** The `@moumantai/app` range the package declares. */
  sdk: z.string(),
  requestedCapabilities: z.array(z.string()),
  grantedCapabilities: z.array(z.string()),
  /**
   * The capability set the preset on disk was generated from. Every preset
   * rewrite leaks a standing-mount generation (P1), so a rewrite happens only
   * when this differs from the granted set.
   */
  presetCapabilities: z.array(z.string()),
  /**
   * Secret names the app's spec declares (`defineApp({ secrets })`), each
   * resolved through `MOUMANTAI_<APP>_<NAME>` on `ctx.credentials`. The
   * directory reads this list to compute readiness; nothing here is a value.
   *
   * Optional rather than `.default([])`: a record written before this field
   * existed parses unchanged either way, but a defaulted field is REQUIRED in
   * the inferred type, which would break every `AppInstall` literal in the
   * tree. Readers normalize with `?? []`.
   */
  secrets: z.array(z.string()).optional(),
  settingsVersion: z.number(),
  state: z.enum(['active', 'staged', 'disabled', 'needs-repair']),
  installedAt: z.number(),
  updatedAt: z.number(),
})

/** Lifecycle state of one installed app. */
export type AppInstallState = z.infer<typeof appInstallSchema>['state']

export const capabilityGrantSchema = z.object({
  granted: z.array(z.string()),
  approvedAt: z.number(),
})

export const directoryDomain = defineDomain({
  name: 'moumantai_directory_v1',
  version: 1,
  tables: {
    app_installs: domainTable(appInstallSchema),
    capability_grants: domainTable(capabilityGrantSchema),
  },
})

/**
 * Which DSH session a chat scope is bound to. A stored row with more fields
 * still parses (the extras are stripped).
 */
export const scopeBindingSchema = z.object({
  scope: z.string(),
  dshSessionId: z.string(),
})

/**
 * What a device declared about itself at its last handshake.
 *
 * Numeric because these are the wire enums (`DeviceClass`, `DeviceShape`) as
 * `ClientHello` carries them; the shell keeps them so a face can be filtered
 * for a device that is not currently connected.
 */
export const deviceProfileSchema = z.object({
  deviceClass: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  shape: z.number().int(),
})

/**
 * One known device.
 *
 * `state` is the whole allowlist: `approved` connects, `pending` is waiting for
 * `moumantai device approve <code>`, `revoked` keeps the row (and its label and
 * focus) so re-approving is one command. There is no separate `paired` column —
 * the admin API projects `paired: state === 'approved'` onto the wire.
 */
export const deviceSchema = z.object({
  deviceId: z.string(),
  state: z.enum(['pending', 'approved', 'revoked']),
  label: z.string(),
  cachedProfile: deviceProfileSchema.optional(),
  lastActiveScope: z.string().optional(),
  lastActiveFace: z.string().optional(),
  firstSeenAt: z.number(),
  lastSeenAt: z.number(),
})

/**
 * The enrollment window: ONE record, ISO-8601 expiry.
 *
 * v1 kept this in `<home>/pairing-window` because the CLI and the server were
 * separate processes with no channel between them. The host is the only writer
 * now (the CLI asks it over the admin API), so the instant lives in the control
 * domain with everything else the shell owns.
 */
export const pairingWindowSchema = z.object({ until: z.string() })

export const faceStateSchema = z.object({
  params: z.record(z.string(), z.unknown()),
  paramsVersion: z.number(),
})

/**
 * One accepted chat request, keyed by its request id: an agent claimed it at
 * `createdAt`. A stored row with more fields still parses (the extras are
 * stripped) — a row this schema refused would fail the whole control domain
 * at open.
 */
export const commandReceiptSchema = z.object({
  createdAt: z.number(),
})

/**
 * One draft. Every field added after the first shape is optional or defaulted:
 * a stored record is parsed against this schema when the domain opens, so an
 * old row reads back with the defaults filled in and the domain keeps
 * `version: 1` — a bump would refuse the existing store (`version-mismatch`).
 */
export const draftSchema = z.object({
  draftId: z.string(),
  /** The app being edited; for a new-app draft, set once its manifest names one. */
  appId: z.string().optional(),
  kind: z.enum(['edit', 'new-app']).default('edit'),
  /** Dev-chat messages sent to this draft since its conversation last reset. */
  messageCount: z.number().int().default(0),
  /** Set when the agent asks for review; cleared by the next message. */
  readyForReview: z.boolean().default(false),
  /** The agent's summary of the change, from its review request. */
  summary: z.string().optional(),
  /** The row config of the mounted preview; absent until a build succeeds. */
  preview: AppRowConfig.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export const promotionSchema = z.object({
  draftId: z.string(),
  appId: z.string(),
  promotedAt: z.number(),
  artifactHash: z.string(),
  summary: z.string().optional(),
  messageCount: z.number().int().default(0),
})

export const controlDomain = defineDomain({
  name: 'moumantai_control_v1',
  version: 1,
  tables: {
    scope_bindings: domainTable(scopeBindingSchema),
    devices: domainTable(deviceSchema),
    pairing_window: domainTable(pairingWindowSchema),
    face_state: domainTable(faceStateSchema),
    command_receipts: domainTable(commandReceiptSchema),
    drafts: domainTable(draftSchema),
    promotions: domainTable(promotionSchema),
  },
})

export const opaqueRecordSchema = z.object({ data: z.unknown() })

export const appContextDomain = defineDomain({
  name: 'moumantai_app_context_v1',
  version: 1,
  tables: { records: domainTable(opaqueRecordSchema) },
})

export const appSettingsDomain = defineDomain({
  name: 'moumantai_app_settings_v1',
  version: 1,
  tables: { records: domainTable(opaqueRecordSchema) },
})

export const appKvDomain = defineDomain({
  name: 'moumantai_app_kv_v1',
  version: 1,
  tables: { records: domainTable(opaqueRecordSchema) },
})

export type AppInstall = z.infer<typeof appInstallSchema>
