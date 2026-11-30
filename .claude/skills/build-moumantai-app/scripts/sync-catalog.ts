#!/usr/bin/env node
/**
 * Retired. This regenerated `references/component-catalog.md` from
 * `server/src/server/protocol/catalog.ts`. Both the generator's source and
 * `server/` itself are gone: the component vocabulary is now generated from the
 * design-system YAML, and the SDK's typed builders are generated from the proto.
 */

console.error(
  [
    'sync-catalog.ts is retired — the component vocabulary has two generated',
    'references of record, and neither is produced from here:',
    '',
    '  shared/protocol/design-system/authoring.md   # author-facing catalog',
    '  shared/protocol/design-system/rendering.md   # renderer-facing contract',
    '    regenerate both:  task design-system:gen   (check: design-system:gen-check)',
    '',
    '  packages/app-sdk/src/ui/generated/options.ts # the typed *Options interfaces',
    '  packages/app-sdk/src/ui/generated/factory.ts',
    '    regenerate:       task protocol:gen        (check: protocol:gen-check)',
    '',
    'references/component-catalog.md is now hand-maintained as a short',
    'authoring cheat sheet. Check it against packages/app-sdk/src/ui/index.ts',
    'when you add a builder.',
  ].join('\n'),
)
process.exit(2)
