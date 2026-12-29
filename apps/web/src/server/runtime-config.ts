import 'server-only';
import { loadRuntimeConfig, type RuntimeConfig } from '@job-scout/core';
import { resolveAuthConfig } from '@/server/auth';

export function validateRuntimeConfigOrExit(): RuntimeConfig {
  try {
    const config = loadRuntimeConfig(process.env);
    if (config.environment === 'production') {
      const authConfig = resolveAuthConfig(process.env);
      if (authConfig?.mode !== 'oidc') {
        throw new Error(
          'Production requires JOBSCOUT_ALLOWED_EMAIL, AUTH_SECRET, AUTH_GOOGLE_ID, and AUTH_GOOGLE_SECRET with JOBSCOUT_MOCK_AUTH disabled.',
        );
      }
    }
    return config;
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        service: 'web',
        message: 'Refusing to start: invalid runtime configuration.',
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }
}
