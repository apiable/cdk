export const CONSTRUCT_NAME = 'apiable-scope-enforcement-oidc'

export const DEFAULT_LAUNCHSTACK_BUCKET = 'apiable-launchstack-templates'

export const launchStackTemplateKey = (version: string): string => `${CONSTRUCT_NAME}/${version}/template.yaml`

export const launchStackCodeKey = (version: string): string => `${CONSTRUCT_NAME}/${version}/authorizer.zip`
