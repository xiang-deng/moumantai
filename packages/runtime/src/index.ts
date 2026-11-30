export {
  AppDirectory,
  EmptySecretError,
  SecretNotDeclaredError,
  SecretRefInvalidError,
} from './directory/index.ts'
export type { AppReadiness, MissingSecret } from './directory/index.ts'
export { ControlStore } from './control-store.ts'
export type { ControlDomainHandle } from './control-store.ts'
export { AppBuilds } from './builds/index.ts'
export {
  AppDatabases,
  DatabaseBusyError,
  NoStagedDatabaseError,
  schemaHashOf,
} from './databases/index.ts'
export {
  MmtInstaller,
  assertPresetRootScanned,
  DEFAULT_INSTALL_TIMEOUT_MS,
  migrationsDirOf,
  rowConfigFor,
  PresetRootNotScannedError,
  RowIdNotHonouredError,
} from './install/index.ts'
export type { InstalledApp, RowBuild } from './install/index.ts'
export { readManifest, MoumantaiManifest, ManifestError } from '@moumantai/app-tools'
export { stageValidate, collectActions, AppValidationError } from './install/validate.ts'
export {
  BUILD_POLICY,
  ensureBuiltDependencies,
  ignoredBuilds,
  ignoredBuildsHint,
  mergeBuildPolicy,
  REQUIRED_BUILT_DEPENDENCIES,
} from './install/pnpm-workspace.ts'
export { runDsh, DshCommandError, DshTimeoutError } from './install/dsh-cli.ts'
export { profileDir, profileName, resolveFromProfile } from './install/profile.ts'
export { moumantaiHome, adminEndpointPath } from './paths.ts'
export { isIgnored as devWatchIsIgnored, linkedApps } from './install/dev-watch.ts'
export type { DevWatchConfig } from './install/dev-watch.ts'
export { importV1, scanV1Home, resolveV1Home, V1_HOME_ENV } from './import-v1/index.ts'
export type {
  AppImportResult,
  ImportAction,
  ImportReport,
  ImportTargets,
  ImportV1Options,
  RecordStore,
  V1AppData,
} from './import-v1/index.ts'
export {
  CAPABILITY_ROWS,
  allowList,
  presetRows,
  presetIdFor,
  writePreset,
  removePreset,
  renderEntryList,
  UnknownCapabilityError,
  InvalidPresetIdError,
} from './presets/index.ts'
export type { DshRow, CapabilityGrantRows, PresetSpec, PresetWriteResult } from './presets/index.ts'
export { AppActivator } from './activator/index.ts'
export type { AppActivatorConfig, AppRowHandle } from './activator/index.ts'
export { AppRowConfig, appRowId, buildOf, pinnedBuildOf, shortBuild } from './app/config.ts'
export { default as AppDataPlane } from './app/data-plane.ts'
export { installedSdkVersion, sdkRangeAdmits } from './app/sdk-range.ts'
export {
  AppActivationError,
  AppNotInstalledError,
  AppUpdatingError,
  FaceParamsInvalidError,
  HomeHasNoContextError,
  MoumantaiRuntimeError,
  SdkRangeError,
} from './errors.ts'
export { createInflight } from './app/inflight.ts'
export type { Inflight } from './app/inflight.ts'
export { createKeyedFifo } from './app/keyed-fifo.ts'
export type { KeyedFifo } from './app/keyed-fifo.ts'
export {
  FaceRuntime,
  filterComponentsForDevice,
  componentTypeOf,
  COMPONENT_SUPPORT,
} from './faces/index.ts'
export {
  MmtDevices,
  deviceCode,
  matchDevice,
  DEVICE_CODE_LENGTH,
  DEFAULT_PRUNE_DAYS,
  MIN_WINDOW_MINUTES,
  MAX_WINDOW_MINUTES,
  DEFAULT_WINDOW_MINUTES,
  DEVICES_NAMESPACE,
  DevicesSettingsSchema,
  pruneVictims,
  DeviceCodeAmbiguousError,
  DeviceUnknownError,
} from './devices/index.ts'
export type {
  DevicesSettings,
  DeviceProfileRow,
  DeviceRow,
  DeviceSeen,
  DeviceState,
  GateVerdict,
  PruneSelector,
} from './devices/index.ts'
export type { FaceMount, FaceStalenessSource, FaceStamp, ResolvedFace } from './faces/index.ts'
export { FaceRegistry } from './faces/face-loader.ts'
export type { FaceResolveDeps, FaceVariantSet } from './faces/face-loader.ts'
export { RefreshRuntime, RefreshScheduler, parseEvery, paramsKeyOf } from './refresh/index.ts'
export type { RefreshSchedulerDeps, RefreshWorkerSpec } from './refresh/index.ts'
export {
  createHomeSpec,
  createLauncherFace,
  HOME_APP_ID,
  HOME_LABEL,
  HOME_ICON,
} from './home/index.ts'
export type { HomeSpecOptions, LauncherEntry } from './home/index.ts'
export {
  buildFacades,
  createAssetCache,
  createHttpClient,
  resolveSecret,
  resolveSecrets,
  credentialName,
  BreakerOpenError,
  BudgetExceededError,
  CapabilityDeniedError,
  CredentialNotConfiguredError,
} from './capabilities/index.ts'
export type { AppCapabilities, AppSecrets, BuildFacadesOptions } from './capabilities/index.ts'
export {
  appContextDomain,
  appKvDomain,
  appSettingsDomain,
  controlDomain,
  directoryDomain,
} from './domains/index.ts'
// Every record schema behind the five domains above, not just the three the
// shell happened to need first: a consumer that reads or writes a domain table
// (the CLI's `import-v1`, the device server's control-domain writes) needs the
// zod schema to build a valid record, and an exported domain whose row shape is
// package-private is only half a public surface.
export {
  appInstallSchema,
  capabilityGrantSchema,
  scopeBindingSchema,
  deviceProfileSchema,
  deviceSchema,
  pairingWindowSchema,
  faceStateSchema,
  commandReceiptSchema,
  draftSchema,
  promotionSchema,
  opaqueRecordSchema,
} from './domains/index.ts'
export type { AppInstall, AppInstallState } from './domains/index.ts'
export type { BindingTarget, ActiveApp, Lease, LeaseKind } from './types.ts'
// Cross-plane event vocabulary. Re-exported so a consumer's
// `import type {} from '@moumantai/runtime'` also loads the `Events`
// declaration merge in `./events.ts` — which is what makes `ctx.on` and
// `ctx.emit` type-check for a `moumantai/*` name in the agent plane and the
// shell without either of them importing this package at value level.
export type {
  AppActivatedEvent,
  AppDisposingEvent,
  AppUpdatingEvent,
  AppUpdatedEvent,
  AppRemovedEvent,
  CatalogChangedEvent,
  FaceUpdatedEvent,
  ViewChangedEvent,
  ToolExecutedEvent,
  NavigateRequestedEvent,
} from './events.ts'

// T7.10 feature barrels — each lane fills its own file; nothing else edits this list.
export * from './registry/index.ts'
export * from './app/settings.ts'
export * from './maintenance/index.ts'
