/**
 * Retired Host service entry — superseded by `src/host/service.ts`.
 *
 * The previous revision of this plugin exposed its Host half as a
 * `TypertRemoteService` subclass bound to a `gitScm` Remote namespace, and this
 * module was that class. That transport is gone: the browser reaches the Host
 * through exact Fetch routes on Connection's `/api` channel, because the
 * official Typert Remote generator is not part of the installed DSH runtime and
 * a namespace could therefore never be mounted.
 *
 * The class is deleted rather than kept as a stub. A stub would have to declare
 * the old nine `@Remote` methods and the old `GIT_SCM_NAMESPACE`, neither of
 * which the wire contract defines any more, and a service that answers with a
 * not-implemented envelope while a real implementation exists beside it is
 * worse than no service at all.
 *
 * What remains here is the re-export of the live implementation, so that the
 * Host half has exactly one entry point (`src/index.ts`, which the Cordis
 * loader imports for the `git-scm` row) and one implementation module
 * (`src/host/service.ts`).
 * @module @local/dsh-git-scm/service
 */
export { registerGitScmRoutes, GitScmHost, MutationChains } from './host/service.js'
export type { Config } from './host/service.js'
