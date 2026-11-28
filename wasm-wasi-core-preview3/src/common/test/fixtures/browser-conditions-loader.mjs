// Forces the preview2/preview3-shim packages to resolve their browser dist,
// mirroring what webpack's web target does. Plain Node always wins the
// "node" export condition, which lacks the browser-only stream/filesystem
// adapters this package's runtime needs. This loader swaps it for
// "browser" when resolving those two packages.
import { register } from 'node:module';

register(import.meta.resolve('./browser-conditions-resolver.mjs'));
