import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Octokit } from "octokit";
import { z } from "zod";
import type { GitHubUserProps } from "./github-handler";
import { presignR2Url } from "./r2-presign";

interface Env {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  // R2 binding for direct reads/deletes from Worker code.
  UPLOADS: R2Bucket;
  // R2 S3-API credentials for generating presigned URLs that Claude can curl to from bash.
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET_NAME: string;
}

// Upload URLs are valid for this long. Enough that a slow phone upload won't time out,
// short enough that a leaked URL has limited blast radius.
const UPLOAD_URL_TTL_SECONDS = 3600;

// Cap blob lifetime. List/cleanup logic can use this to age out stale uploads
// that were never committed.
const BLOB_MAX_AGE_SECONDS = 24 * 3600;

// Workflows this server may start, per repository, and the one branch each is started from.
// Starting a workflow runs code that holds the repository's secrets, so the list is closed:
// a repository or workflow file that is not here is refused before GitHub is called. The
// branch is fixed for the same reason — a workflow file on another branch is different code.
const RUNNABLE_WORKFLOWS: Record<string, { ref: string; workflows: string[] }> = {
  "boodleai/baby-previews": {
    ref: "main",
    workflows: ["publish.yml", "retire.yml"],
  },
};

// After a dispatch GitHub takes a moment to create the run. Look for it this many times,
// this far apart, before reporting that it was started but not yet found.
const RUN_LOOKUP_ATTEMPTS = 6;
const RUN_LOOKUP_INTERVAL_MS = 2000;

export class GitHubMCP extends McpAgent<Env, unknown, GitHubUserProps> {
  server = new McpServer({
    name: "github-mcp",
    version: "0.8.0",
  });

  private get octokit() {
    return new Octokit({ auth: this.userProps.accessToken });
  }

  /**
   * Narrowed accessor for this.props. The McpAgent base class types props as
   * possibly-undefined; in our auth flow it's always set by the time init()
   * runs, so we assert that here once rather than every callsite.
   */
  private get userProps(): GitHubUserProps {
    return this.props as GitHubUserProps;
  }

  /**
   * Per-user blob key. Scoping by GitHub login keeps users from reading each
   * other's pending uploads even if a blob_id leaked.
   */
  private blobKey(blobId: string): string {
    return `uploads/${this.userProps.login}/${blobId}`;
  }

  async init() {
    this.server.tool(
      "list_repos",
      "List repositories accessible to the authenticated user. Returns name, full_name, default_branch, and visibility. Use page to paginate if you have more than 100 repos.",
      {
        per_page: z.number().int().min(1).max(100).default(100),
        page: z.number().int().min(1).default(1),
        sort: z
          .enum(["created", "updated", "pushed", "full_name"])
          .default("updated"),
      },
      async ({ per_page, page, sort }) => {
        const { data } =
          await this.octokit.rest.repos.listForAuthenticatedUser({
            per_page,
            page,
            sort,
          });
        const repos = data.map((r) => ({
          name: r.name,
          full_name: r.full_name,
          default_branch: r.default_branch,
          visibility: r.visibility,
          updated_at: r.updated_at,
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(repos, null, 2) }],
        };
      }
    );

    this.server.tool(
      "create_repo",
      "Create a new GitHub repository, either under the authenticated user's account or inside an organization. Pass `org` to create it in an organization (e.g. 'boodleai'); omit it to create a personal repo under the authenticated user. Defaults to private and to auto_init:true, which seeds an empty README so the repo has a committable default branch immediately — leave auto_init on unless you plan to push pre-existing history yourself. Returns full_name, html_url, default_branch, and clone_url.",
      {
        name: z.string().describe("Repository name, e.g. 'my-new-service'"),
        org: z
          .string()
          .optional()
          .describe(
            "Organization login to create the repo under, e.g. 'boodleai'. Omit to create under the authenticated user."
          ),
        description: z.string().optional(),
        private: z
          .boolean()
          .default(true)
          .describe("Whether the repo is private. Defaults to true."),
        auto_init: z
          .boolean()
          .default(true)
          .describe(
            "Seed an empty README so the repo has a default branch that can be committed to right away. Set false only when pushing existing history."
          ),
        gitignore_template: z
          .string()
          .optional()
          .describe(
            "Name of a .gitignore template, e.g. 'Node', 'Python', 'Scala'. Only applied when auto_init is true."
          ),
        license_template: z
          .string()
          .optional()
          .describe(
            "SPDX license keyword, e.g. 'mit'. Only applied when auto_init is true."
          ),
        default_branch: z
          .string()
          .optional()
          .describe(
            "Rename the initial branch to this after creation, e.g. 'main'. Only takes effect when auto_init is true."
          ),
      },
      async ({
        name,
        org,
        description,
        private: isPrivate,
        auto_init,
        gitignore_template,
        license_template,
        default_branch,
      }) => {
        try {
          const { data: repo } = org
            ? await this.octokit.rest.repos.createInOrg({
                org,
                name,
                description,
                private: isPrivate,
                auto_init,
                gitignore_template,
                license_template,
              })
            : await this.octokit.rest.repos.createForAuthenticatedUser({
                name,
                description,
                private: isPrivate,
                auto_init,
                gitignore_template,
                license_template,
              });

          // GitHub names the initial branch per the account/org default (usually
          // 'main'). Only rename when the caller asked for something different,
          // and only when there's actually a branch to rename (auto_init).
          let finalDefaultBranch = repo.default_branch;
          if (
            auto_init &&
            default_branch &&
            default_branch !== repo.default_branch
          ) {
            try {
              await this.octokit.rest.repos.renameBranch({
                owner: repo.owner.login,
                repo: repo.name,
                branch: repo.default_branch,
                new_name: default_branch,
              });
              finalDefaultBranch = default_branch;
            } catch {
              // Non-fatal: the repo exists, only the rename failed. Report the
              // branch GitHub actually created rather than failing the call.
            }
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "created",
                    full_name: repo.full_name,
                    html_url: repo.html_url,
                    private: repo.private,
                    default_branch: finalDefaultBranch,
                    clone_url: repo.clone_url,
                    committable: auto_init,
                    note: auto_init
                      ? "Initialized with a README — commit_from_blob/commit_files can target the default branch right away."
                      : "Empty repo with no branches yet. The commit tools need an existing ref, so create the first commit/branch before using them.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (err: unknown) {
          const e = err as {
            status?: number;
            message?: string;
            response?: { data?: { message?: string } };
          };
          const status = e?.status;
          const ghMessage =
            e?.response?.data?.message ?? e?.message ?? "unknown error";
          let hint = "";
          if (status === 422) {
            hint =
              " A repo with this name may already exist on that account/org, or the name is invalid.";
          } else if (status === 403) {
            hint =
              " The OAuth grant may lack rights to create repos here, or the org restricts third-party OAuth apps — an org owner may need to approve the app.";
          } else if (status === 404 && org) {
            hint = ` Organization '${org}' not found, or you lack repo-creation rights in it.`;
          }
          return {
            content: [
              {
                type: "text",
                text: `Failed to create repo: ${ghMessage} (HTTP ${status ?? "?"}).${hint}`,
              },
            ],
            isError: true,
          };
        }
      }
    );

    this.server.tool(
      "read_file",
      "Read a file's contents from a repository at a given ref (branch, tag, or commit SHA).",
      {
        owner: z.string(),
        repo: z.string(),
        path: z.string(),
        ref: z.string().optional(),
      },
      async ({ owner, repo, path, ref }) => {
        const { data } = await this.octokit.rest.repos.getContent({
          owner,
          repo,
          path,
          ref,
        });
        if (Array.isArray(data) || data.type !== "file") {
          return {
            content: [
              { type: "text", text: `Path is not a file: ${path}` },
            ],
            isError: true,
          };
        }
        const stripped = data.content.replace(/\n/g, "");
        const bytes = Uint8Array.from(atob(stripped), (c) => c.charCodeAt(0));
        const content = new TextDecoder("utf-8").decode(bytes);
        return {
          content: [{ type: "text", text: content }],
        };
      }
    );

    this.server.tool(
      "create_branch",
      "Create a new branch from an existing branch in a repository.",
      {
        owner: z.string(),
        repo: z.string(),
        name: z.string().describe("Name of the new branch"),
        from_branch: z.string().default("main"),
      },
      async ({ owner, repo, name, from_branch }) => {
        const { data: ref } = await this.octokit.rest.git.getRef({
          owner,
          repo,
          ref: `heads/${from_branch}`,
        });
        await this.octokit.rest.git.createRef({
          owner,
          repo,
          ref: `refs/heads/${name}`,
          sha: ref.object.sha,
        });
        return {
          content: [
            {
              type: "text",
              text: `Created branch ${name} from ${from_branch} (sha ${ref.object.sha.slice(0, 7)})`,
            },
          ],
        };
      }
    );

    this.server.tool(
      "commit_files",
      "Atomically commit one or more files to a branch. Creates a single commit containing all changes. NOTE: content here passes through Claude's token generation and can be truncated for large files. Prefer commit_from_blob (with the upload flow) for anything beyond trivially small content.",
      {
        owner: z.string(),
        repo: z.string(),
        branch: z.string(),
        message: z.string(),
        files: z
          .array(
            z.object({
              path: z.string(),
              content: z.string(),
            })
          )
          .min(1)
          .max(50),
      },
      async ({ owner, repo, branch, message, files }) => {
        const { data: ref } = await this.octokit.rest.git.getRef({
          owner,
          repo,
          ref: `heads/${branch}`,
        });
        const parentSha = ref.object.sha;

        const { data: parentCommit } = await this.octokit.rest.git.getCommit({
          owner,
          repo,
          commit_sha: parentSha,
        });
        const baseTreeSha = parentCommit.tree.sha;

        const blobs = await Promise.all(
          files.map(async (file) => {
            const encoded = btoa(unescape(encodeURIComponent(file.content)));
            const { data: blob } = await this.octokit.rest.git.createBlob({
              owner,
              repo,
              content: encoded,
              encoding: "base64",
            });
            return {
              path: file.path,
              mode: "100644" as const,
              type: "blob" as const,
              sha: blob.sha,
            };
          })
        );

        const { data: newTree } = await this.octokit.rest.git.createTree({
          owner,
          repo,
          base_tree: baseTreeSha,
          tree: blobs,
        });

        const { data: newCommit } = await this.octokit.rest.git.createCommit({
          owner,
          repo,
          message,
          tree: newTree.sha,
          parents: [parentSha],
        });

        await this.octokit.rest.git.updateRef({
          owner,
          repo,
          ref: `heads/${branch}`,
          sha: newCommit.sha,
        });

        return {
          content: [
            {
              type: "text",
              text: `Committed ${files.length} file(s) to ${branch} (sha ${newCommit.sha.slice(0, 7)})`,
            },
          ],
        };
      }
    );

    this.server.tool(
      "open_pr",
      "Open a pull request from a head branch to a base branch.",
      {
        owner: z.string(),
        repo: z.string(),
        head: z.string().describe("Branch with changes"),
        base: z.string().default("main").describe("Branch to merge into"),
        title: z.string(),
        body: z.string().optional(),
        draft: z.boolean().default(false),
      },
      async ({ owner, repo, head, base, title, body, draft }) => {
        const { data: pr } = await this.octokit.rest.pulls.create({
          owner,
          repo,
          head,
          base,
          title,
          body,
          draft,
        });
        return {
          content: [
            {
              type: "text",
              text: `Opened PR #${pr.number}: ${pr.html_url}`,
            },
          ],
        };
      }
    );

    this.server.tool(
      "get_pr_status",
      "Get the state, mergeability, and CI check status of a pull request.",
      {
        owner: z.string(),
        repo: z.string(),
        pr_number: z.number().int(),
      },
      async ({ owner, repo, pr_number }) => {
        const { data: pr } = await this.octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: pr_number,
        });
        const { data: checks } = await this.octokit.rest.checks.listForRef({
          owner,
          repo,
          ref: pr.head.sha,
        });
        const summary = {
          number: pr.number,
          state: pr.state,
          merged: pr.merged,
          mergeable: pr.mergeable,
          head: pr.head.ref,
          base: pr.base.ref,
          checks: checks.check_runs.map((c) => ({
            name: c.name,
            status: c.status,
            conclusion: c.conclusion,
          })),
        };
        return {
          content: [
            { type: "text", text: JSON.stringify(summary, null, 2) },
          ],
        };
      }
    );

    this.server.tool(
      "list_milestones",
      "List milestones for a repository. Returns each milestone's number, title, state, open/closed issue counts, and due date. Use the milestone number with list_issues to filter issues by milestone.",
      {
        owner: z.string(),
        repo: z.string(),
        state: z
          .enum(["open", "closed", "all"])
          .default("all")
          .describe("Filter by milestone state"),
        sort: z
          .enum(["due_on", "completeness"])
          .default("due_on")
          .describe("Sort field"),
        direction: z
          .enum(["asc", "desc"])
          .default("desc")
          .describe("Sort direction"),
        per_page: z.number().int().min(1).max(100).default(100),
        page: z.number().int().min(1).default(1),
      },
      async ({ owner, repo, state, sort, direction, per_page, page }) => {
        const { data } = await this.octokit.rest.issues.listMilestones({
          owner,
          repo,
          state,
          sort,
          direction,
          per_page,
          page,
        });
        const milestones = data.map((m) => ({
          number: m.number,
          title: m.title,
          state: m.state,
          open_issues: m.open_issues,
          closed_issues: m.closed_issues,
          due_on: m.due_on,
          description: m.description ?? "",
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(milestones, null, 2) }],
        };
      }
    );

    this.server.tool(
      "list_issues",
      "List issues for a repository. Supports filtering by state, labels, milestone, and date. Pass milestone as a milestone number (from list_milestones) or the special values 'none' or '*'. Use since to find issues created or updated after a specific date (ISO 8601). Returns issue number, title, body, state, labels, milestone, created_at, and updated_at.",
      {
        owner: z.string(),
        repo: z.string(),
        state: z
          .enum(["open", "closed", "all"])
          .default("all")
          .describe("Filter by issue state"),
        labels: z
          .string()
          .optional()
          .describe("Comma-separated list of label names to filter by, e.g. 'bug,codetree-epic'"),
        milestone: z
          .string()
          .optional()
          .describe("Filter by milestone. Pass a milestone number (use list_milestones to look up the number by title), or '*' for any milestone, or 'none' for issues with no milestone."),
        since: z
          .string()
          .optional()
          .describe("Only return issues updated at or after this time (ISO 8601, e.g. '2026-04-06T00:00:00Z')"),
        per_page: z.number().int().min(1).max(100).default(30),
        page: z.number().int().min(1).default(1),
      },
      async ({ owner, repo, state, labels, milestone, since, per_page, page }) => {
        const { data } = await this.octokit.rest.issues.listForRepo({
          owner,
          repo,
          state,
          labels,
          milestone,
          since,
          per_page,
          page,
        });
        // Filter out pull requests (GitHub's issues API returns PRs too)
        const issues = data
          .filter((i) => !i.pull_request)
          .map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state,
            labels: i.labels.map((l) => (typeof l === "string" ? l : l.name)),
            milestone: i.milestone ? { number: i.milestone.number, title: i.milestone.title } : null,
            created_at: i.created_at,
            updated_at: i.updated_at,
            url: i.html_url,
            body: i.body ?? "",
          }));
        return {
          content: [{ type: "text", text: JSON.stringify(issues, null, 2) }],
        };
      }
    );

    this.server.tool(
      "get_issue",
      "Get the full details of a single issue by number, including its complete body text.",
      {
        owner: z.string(),
        repo: z.string(),
        issue_number: z.number().int(),
      },
      async ({ owner, repo, issue_number }) => {
        const { data: issue } = await this.octokit.rest.issues.get({
          owner,
          repo,
          issue_number,
        });
        const result = {
          number: issue.number,
          title: issue.title,
          state: issue.state,
          labels: issue.labels.map((l) => (typeof l === "string" ? l : l.name)),
          milestone: issue.milestone ? { number: issue.milestone.number, title: issue.milestone.title } : null,
          created_at: issue.created_at,
          updated_at: issue.updated_at,
          url: issue.html_url,
          body: issue.body ?? "",
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }
    );

    // ====================================================================
    // Branches and GitHub Actions
    // ====================================================================

    this.server.tool(
      "list_branches",
      "List branches in a repository, optionally only those whose name starts with a prefix (e.g. prefix 'baby/' or 'baby/octocat'). Returns each branch's name and head commit SHA.",
      {
        owner: z.string(),
        repo: z.string(),
        prefix: z
          .string()
          .optional()
          .describe("Only branches whose name starts with this, e.g. 'baby/'"),
        per_page: z.number().int().min(1).max(100).default(100),
        page: z.number().int().min(1).default(1),
      },
      async ({ owner, repo, prefix, per_page, page }) => {
        const { data } = await this.octokit.rest.git.listMatchingRefs({
          owner,
          repo,
          ref: `heads/${prefix ?? ""}`,
          per_page,
          page,
        });
        const branches = data.map((r) => ({
          name: r.ref.replace(/^refs\/heads\//, ""),
          sha: r.object.sha,
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(branches, null, 2) }],
        };
      }
    );

    this.server.tool(
      "run_workflow",
      `Start a GitHub Actions workflow (workflow_dispatch) as the authenticated user and return the run it created. Only these workflows can be started, each from its fixed branch: ${describeRunnableWorkflows()}. Pass the workflow's inputs as strings. Follow up with get_workflow_run to see how the run went.`,
      {
        owner: z.string(),
        repo: z.string(),
        workflow: z
          .string()
          .describe("Workflow file name, e.g. 'publish.yml'"),
        inputs: z
          .record(z.string())
          .default({})
          .describe("Inputs the workflow declares, as strings"),
      },
      async ({ owner, repo, workflow, inputs }) => {
        const allowed = RUNNABLE_WORKFLOWS[`${owner}/${repo}`.toLowerCase()];
        if (!allowed || !allowed.workflows.includes(workflow)) {
          return {
            content: [
              {
                type: "text",
                text: `This server does not start ${workflow} in ${owner}/${repo}. It can start: ${describeRunnableWorkflows()}.`,
              },
            ],
            isError: true,
          };
        }

        // GitHub's dispatch call returns nothing, so the run is found afterwards by
        // who started it and when. The clock is read from GitHub's own reply to stay
        // clear of any drift between this Worker and GitHub.
        try {
          const before = await this.octokit.rest.repos.get({ owner, repo });
          const serverNow = Date.parse(before.headers.date ?? "") || Date.now();
          const since = new Date(serverNow - 5000).toISOString();

          await this.octokit.rest.actions.createWorkflowDispatch({
            owner,
            repo,
            workflow_id: workflow,
            ref: allowed.ref,
            inputs,
          });

          for (let attempt = 0; attempt < RUN_LOOKUP_ATTEMPTS; attempt++) {
            await new Promise((resolve) =>
              setTimeout(resolve, RUN_LOOKUP_INTERVAL_MS)
            );
            const { data } = await this.octokit.rest.actions.listWorkflowRuns({
              owner,
              repo,
              workflow_id: workflow,
              event: "workflow_dispatch",
              actor: this.userProps.login,
              created: `>=${since}`,
              per_page: 5,
            });
            const run = data.workflow_runs[0];
            if (run) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        status: "started",
                        run_id: run.id,
                        title: run.display_title,
                        url: run.html_url,
                        started_by: this.userProps.login,
                      },
                      null,
                      2
                    ),
                  },
                ],
              };
            }
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "started",
                    run_id: null,
                    note: "GitHub accepted the request but the run has not appeared yet. It is listed on the repository's Actions page.",
                    url: `https://github.com/${owner}/${repo}/actions/workflows/${workflow}`,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (err: unknown) {
          const e = err as {
            status?: number;
            message?: string;
            response?: { data?: { message?: string } };
          };
          const status = e?.status;
          const ghMessage =
            e?.response?.data?.message ?? e?.message ?? "unknown error";
          let hint = "";
          if (status === 404) {
            hint =
              " The workflow file may not exist on that branch, or you may not have access to the repository.";
          } else if (status === 403) {
            hint =
              " Starting a workflow needs write access to the repository.";
          } else if (status === 422) {
            hint =
              " The inputs may not match what the workflow declares.";
          }
          return {
            content: [
              {
                type: "text",
                text: `Failed to start ${workflow}: ${ghMessage} (HTTP ${status ?? "?"}).${hint}`,
              },
            ],
            isError: true,
          };
        }
      }
    );

    this.server.tool(
      "get_workflow_run",
      "Get the state of a GitHub Actions run: whether it is queued, in progress or completed, its conclusion, and each job with the step that failed, if any. Use the run_id from run_workflow.",
      {
        owner: z.string(),
        repo: z.string(),
        run_id: z.number().int(),
      },
      async ({ owner, repo, run_id }) => {
        const { data: run } = await this.octokit.rest.actions.getWorkflowRun({
          owner,
          repo,
          run_id,
        });
        const { data: jobs } =
          await this.octokit.rest.actions.listJobsForWorkflowRun({
            owner,
            repo,
            run_id,
            per_page: 100,
          });
        const summary = {
          run_id: run.id,
          title: run.display_title,
          workflow: run.path,
          status: run.status,
          conclusion: run.conclusion,
          started_by: run.actor?.login ?? null,
          created_at: run.created_at,
          updated_at: run.updated_at,
          url: run.html_url,
          jobs: jobs.jobs.map((j) => ({
            name: j.name,
            status: j.status,
            conclusion: j.conclusion,
            failed_step:
              j.steps?.find((s) => s.conclusion === "failure")?.name ?? null,
          })),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        };
      }
    );

    // ====================================================================
    // Large-file upload flow
    // ====================================================================

    this.server.tool(
      "get_upload_url",
      "Generate a presigned URL that Claude can curl a file to from bash. Returns {blob_id, upload_url, expires_in_seconds}. Pair with commit_from_blob to push the uploaded file to GitHub. For multi-file atomic commits, call this once per file then pass all blob_ids to commit_from_blob.",
      {
        filename: z
          .string()
          .optional()
          .describe(
            "Optional filename hint, used only for the blob_id. Has no effect on what path the file ends up at in the repo."
          ),
      },
      async ({ filename }) => {
        const blobId = generateBlobId(filename);
        const uploadUrl = await presignR2Url({
          accessKeyId: this.env.R2_ACCESS_KEY_ID,
          secretAccessKey: this.env.R2_SECRET_ACCESS_KEY,
          accountId: this.env.R2_ACCOUNT_ID,
          bucket: this.env.R2_BUCKET_NAME,
          key: this.blobKey(blobId),
          method: "PUT",
          expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  blob_id: blobId,
                  upload_url: uploadUrl,
                  expires_in_seconds: UPLOAD_URL_TTL_SECONDS,
                  curl_hint: `curl -X PUT --data-binary @<path-to-file> "${uploadUrl.slice(0, 80)}..."`,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    );

    this.server.tool(
      "commit_from_blob",
      "Commit one or more previously-uploaded blobs to a GitHub repo as a single atomic commit. Use get_upload_url N times first (once per file), upload each via curl from bash, then call this with `blobs: [{blob_id, path}, ...]`. The Worker reads each blob from R2 and writes them to GitHub server-to-server in one commit. The legacy single-file shape (top-level `blob_id` + `path`) is still accepted but `blobs` is preferred — multi-file atomic commits are the default flow.",
      {
        owner: z.string(),
        repo: z.string(),
        branch: z.string(),
        message: z.string().describe("Git commit message"),
        blobs: z
          .array(
            z.object({
              blob_id: z.string().describe("Returned by get_upload_url"),
              path: z.string().describe("Destination path in the repo, e.g. 'src/foo.html'"),
            })
          )
          .min(1)
          .max(50)
          .optional()
          .describe("Array of blobs to commit together. Preferred. Use this for both single- and multi-file commits."),
        blob_id: z.string().optional().describe("Legacy single-file shape. Prefer `blobs` instead."),
        path: z.string().optional().describe("Legacy single-file shape. Prefer `blobs` instead."),
        delete_blob_after: z
          .boolean()
          .default(true)
          .describe("Delete the R2 blobs once the commit succeeds. Defaults true; set false if you want to commit the same blobs to multiple repos."),
      },
      async ({ owner, repo, branch, message, blobs, blob_id, path, delete_blob_after }) => {
        // ---- Normalize input into a single blobs[] array ----
        let entries: Array<{ blob_id: string; path: string }>;
        if (blobs && blobs.length > 0) {
          if (blob_id || path) {
            return {
              content: [{
                type: "text",
                text: "Pass either `blobs` (preferred) or the legacy top-level `blob_id`+`path` — not both.",
              }],
              isError: true,
            };
          }
          entries = blobs;
        } else if (blob_id && path) {
          entries = [{ blob_id, path }];
        } else {
          return {
            content: [{
              type: "text",
              text: "Missing required input. Provide either `blobs: [{blob_id, path}, ...]` (preferred) or top-level `blob_id` + `path` (legacy single-file shape).",
            }],
            isError: true,
          };
        }

        const seenPaths = new Set<string>();
        for (const e of entries) {
          if (seenPaths.has(e.path)) {
            return {
              content: [{
                type: "text",
                text: `Duplicate path "${e.path}" in blobs. Each path can only appear once per commit.`,
              }],
              isError: true,
            };
          }
          seenPaths.add(e.path);
        }

        const fetched = await Promise.all(
          entries.map(async (e) => {
            const obj = await this.env.UPLOADS.get(this.blobKey(e.blob_id));
            return { entry: e, obj };
          })
        );
        const missing = fetched.filter((f) => !f.obj).map((f) => f.entry.blob_id);
        if (missing.length > 0) {
          return {
            content: [{
              type: "text",
              text: `No blob found for blob_id(s): ${missing.join(", ")}. Did get_upload_url succeed for each, and did each curl upload return 200?`,
            }],
            isError: true,
          };
        }

        const fileData = await Promise.all(
          fetched.map(async (f) => {
            const buf = await f.obj!.arrayBuffer();
            return {
              entry: f.entry,
              bytes: buf,
              size: buf.byteLength,
              base64: arrayBufferToBase64(buf),
            };
          })
        );

        const { data: ref } = await this.octokit.rest.git.getRef({
          owner,
          repo,
          ref: `heads/${branch}`,
        });
        const parentSha = ref.object.sha;

        const { data: parentCommit } = await this.octokit.rest.git.getCommit({
          owner,
          repo,
          commit_sha: parentSha,
        });

        const treeEntries = await Promise.all(
          fileData.map(async (fd) => {
            const { data: gitBlob } = await this.octokit.rest.git.createBlob({
              owner,
              repo,
              content: fd.base64,
              encoding: "base64",
            });
            return {
              path: fd.entry.path,
              mode: "100644" as const,
              type: "blob" as const,
              sha: gitBlob.sha,
            };
          })
        );

        const { data: newTree } = await this.octokit.rest.git.createTree({
          owner,
          repo,
          base_tree: parentCommit.tree.sha,
          tree: treeEntries,
        });

        const { data: newCommit } = await this.octokit.rest.git.createCommit({
          owner,
          repo,
          message,
          tree: newTree.sha,
          parents: [parentSha],
        });

        await this.octokit.rest.git.updateRef({
          owner,
          repo,
          ref: `heads/${branch}`,
          sha: newCommit.sha,
        });

        if (delete_blob_after) {
          await Promise.all(
            entries.map((e) => this.env.UPLOADS.delete(this.blobKey(e.blob_id)))
          );
        }

        return {
          content: [{
            type: "text",
            text: JSON.stringify(
              {
                status: "committed",
                commit_sha: newCommit.sha,
                commit_url: `https://github.com/${owner}/${repo}/commit/${newCommit.sha}`,
                files_committed: entries.length,
                files: fileData.map((fd) => ({ path: fd.entry.path, size_bytes: fd.size })),
                blobs_deleted: delete_blob_after,
              },
              null,
              2
            ),
          }],
        };
      }
    );

    this.server.tool(
      "list_my_blobs",
      "List pending uploads for the current user (uncommitted blobs in R2). Useful for cleanup or debugging an interrupted upload flow.",
      {},
      async () => {
        const prefix = `uploads/${this.userProps.login}/`;
        const listed = await this.env.UPLOADS.list({ prefix, limit: 100 });
        const items = listed.objects.map((o) => ({
          blob_id: o.key.slice(prefix.length),
          size: o.size,
          uploaded: o.uploaded,
          age_seconds: Math.floor(
            (Date.now() - new Date(o.uploaded).getTime()) / 1000
          ),
        }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  blob_max_age_seconds: BLOB_MAX_AGE_SECONDS,
                  pending: items,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    );
  }
}

/**
 * The workflows run_workflow may start, as text for the tool description and for
 * the refusal message, so both always match the list the tool enforces.
 */
function describeRunnableWorkflows(): string {
  return Object.entries(RUNNABLE_WORKFLOWS)
    .map(
      ([repo, { ref, workflows }]) =>
        `${repo} (${workflows.join(", ")} on ${ref})`
    )
    .join("; ");
}

/**
 * Generate a URL-safe blob ID. Includes a short random suffix and, if a
 * filename hint was provided, a sanitized slug so list_my_blobs is human-readable.
 */
function generateBlobId(filenameHint?: string): string {
  const randomPart = crypto
    .getRandomValues(new Uint8Array(8))
    .reduce((acc, b) => acc + b.toString(16).padStart(2, "0"), "");
  if (!filenameHint) return randomPart;
  const slug = filenameHint
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return slug ? `${randomPart}-${slug}` : randomPart;
}

/**
 * Convert an ArrayBuffer to a base64 string without blowing the stack on
 * large buffers. Workers' atob/btoa apply only to binary strings, so we
 * chunk and concatenate.
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000; // 32KB chunks keep us well clear of any arg-length limits
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + CHUNK))
    );
  }
  return btoa(binary);
}
