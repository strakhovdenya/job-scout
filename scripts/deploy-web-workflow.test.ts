import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/deploy-web.yml');
const TERRAFORM_DIR = resolve(REPO_ROOT, 'infra/terraform');

const SHA_PINNED_USES_PATTERN =
  /^uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}(?:\s+#\s+\S.*)?$/;

function readWorkflowText(): string {
  expect(
    existsSync(WORKFLOW_PATH),
    'Expected .github/workflows/deploy-web.yml to exist',
  ).toBe(true);
  return readFileSync(WORKFLOW_PATH, 'utf8');
}

function extractTopLevelSection(yaml: string, sectionName: string): string {
  const lines = yaml.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => line === `${sectionName}:`);
  if (startIndex === -1) {
    return '';
  }
  const body: string[] = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('#')) {
      break;
    }
    body.push(line);
  }
  return body.join('\n');
}

function extractUsesLines(yaml: string): readonly string[] {
  return yaml
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*-\s*/, '').trim())
    .filter((line) => line.startsWith('uses:'));
}

function readTerraformRootSources(): ReadonlyMap<string, string> {
  const entries = readdirSync(TERRAFORM_DIR, { withFileTypes: true });
  const files = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.tf')) {
      files.set(
        entry.name,
        readFileSync(resolve(TERRAFORM_DIR, entry.name), 'utf8'),
      );
    }
  }
  return files;
}

describe('M4 Slice C: deploy-web.yml manual WIF CD contract', () => {
  it('restricts trigger strictly to manual workflow_dispatch on main', () => {
    const yaml = readWorkflowText();
    const onSection = extractTopLevelSection(yaml, 'on');

    expect(onSection).toMatch(/^\s+workflow_dispatch:/m);
    expect(onSection).not.toMatch(
      /^\s+(?:push|pull_request|pull_request_target|schedule|workflow_call):/m,
    );
    expect(yaml).toMatch(/^\s+if:\s+github\.ref == 'refs\/heads\/main'\s*$/m);
  });

  it('enforces minimal permissions, WIF authentication, and SHA-pinned actions', () => {
    const yaml = readWorkflowText();
    const topPermissions = extractTopLevelSection(yaml, 'permissions');

    expect(topPermissions).toMatch(/^\s+contents:\s+read\s*$/m);
    expect(topPermissions).not.toMatch(/write/);

    expect(yaml).toMatch(/^\s+id-token:\s+write\s*$/m);
    expect(yaml).toMatch(/^\s+persist-credentials:\s+false\s*$/m);
    expect(yaml).toMatch(/^\s+workload_identity_provider:/m);
    expect(yaml).toMatch(/^\s+service_account:/m);
    expect(yaml).not.toMatch(/credentials_json|GOOGLE_APPLICATION_CREDENTIALS/);

    const usesLines = extractUsesLines(yaml);
    expect(usesLines.length).toBeGreaterThanOrEqual(3);
    for (const usesLine of usesLines) {
      expect(
        usesLine,
        `Action must be pinned to 40-char SHA: ${usesLine}`,
      ).toMatch(SHA_PINNED_USES_PATTERN);
    }
    expect(usesLines.some((line) => line.includes('actions/checkout@'))).toBe(
      true,
    );
    expect(
      usesLines.some((line) => line.includes('google-github-actions/auth@')),
    ).toBe(true);
    expect(
      usesLines.some((line) =>
        line.includes('google-github-actions/setup-gcloud@'),
      ),
    ).toBe(true);
  });

  it('builds apps/web/Dockerfile and deploys an immutable digest to Cloud Run Service without hardcoded secrets', () => {
    const yaml = readWorkflowText();

    expect(yaml).toMatch(
      /docker build[^\n]*(?:--file|-f)\s+apps\/web\/Dockerfile/,
    );
    expect(yaml).toMatch(/image_summary\.fully_qualified_digest/);
    expect(yaml).toMatch(/gcloud run (?:services update|deploy)\b/);
    expect(yaml).toMatch(/--image\b/);
    expect(yaml).toMatch(/--region\b/);
    expect(yaml).toMatch(/--project\b/);
    expect(yaml).not.toMatch(/gcloud run jobs update\b/);
    expect(yaml).toMatch(/^\s+environment:\s+production\s*$/m);
    expect(yaml).toMatch(/^\s+cancel-in-progress:\s+false\s*$/m);
    expect(yaml).toMatch(/^\s+timeout-minutes:\s+\d+\s*$/m);

    expect(yaml).not.toMatch(
      /JOBSCOUT_MOCK_AUTH|FIRESTORE_EMULATOR_HOST|AUTH_SECRET=|AUTH_GOOGLE_SECRET=|BEGIN [A-Z ]*PRIVATE KEY|AIza[0-9A-Za-z_-]{35}/,
    );
  });
});

describe('M4 Slice C: Terraform static security invariants', () => {
  it('declares web.tf and forbids secret versions, SA keys, primitive roles, mock/emulator env, and non-Cloud-Run allUsers', () => {
    const tfFiles = readTerraformRootSources();
    const webTf = tfFiles.get('web.tf');

    expect(webTf, 'Expected infra/terraform/web.tf to exist').toBeDefined();
    expect(webTf).not.toMatch(/JOBSCOUT_MOCK_AUTH|FIRESTORE_EMULATOR_HOST/);

    for (const [fileName, content] of tfFiles) {
      expect(
        content,
        `${fileName} must not declare plaintext secret versions`,
      ).not.toMatch(/resource\s+"google_secret_manager_secret_version"/);
      expect(
        content,
        `${fileName} must not create static service account keys`,
      ).not.toMatch(/resource\s+"google_service_account_key"/);
      expect(
        content,
        `${fileName} must not grant primitive roles/owner or roles/editor`,
      ).not.toMatch(/"roles\/(?:owner|editor)"/);

      const allUsersMatches = [
        ...content.matchAll(/"all(?:Users|AuthenticatedUsers)"/g),
      ];
      for (const match of allUsersMatches) {
        const preceding = content.slice(0, match.index);
        const lastResourceHeader = [
          ...preceding.matchAll(/resource\s+"([^"]+)"\s+"[^"]+"/g),
        ].at(-1);
        expect(
          lastResourceHeader?.[1],
          `${fileName} may only grant allUsers on google_cloud_run_v2_service_iam_member`,
        ).toBe('google_cloud_run_v2_service_iam_member');
      }
    }
  });
});
