# AWS deploy role

`rgss-github-deploy` is the IAM role that `.github/workflows/deploy-aws.yml` assumes through
GitHub OIDC to run `sst deploy --stage production`. Two documents define it:

| File | What it is |
|---|---|
| `oidc-trust.json` | Trust policy: who may assume the role |
| `deploy-policy.json` | Permissions policy: what the role may do (replaces `AdministratorAccess`, #203) |

Account `343277178041`, region `ap-southeast-1`. ACM certificates and CloudFront are global
(`us-east-1`).

## Trust policy

Only a job running in the `production-aws` GitHub environment can assume the role. Its OIDC
subject is `repo:royalglowsalonspa/theroyalglow-webapp:environment:production-aws`, the
subject of all 29 assumptions CloudTrail holds (09/09 to 27/11/2026). That environment's deployment
branch policy admits only `prod`, so a workflow on any other branch, or on a pull request,
can't get credentials. The previous trust policy accepted `repo:royalglowsalonspa/theroyalglow-webapp:*`,
any workflow on any ref.

Keep the environment's branch policy at `prod` only: the trust policy relies on it for the
branch check.

## Permissions policy

Derived on 05/12/2026 from what SST has used: the role's IAM last-accessed report (since the
role was created on 13/08/2026), the CloudTrail events of its `GitHubActions` sessions over the
last 90 days, and the resources the current `sst.config.ts` creates.

| Service | Scope |
|---|---|
| S3 | The SST state and asset buckets (`sst-state-*`, `sst-asset-*`) and the app's buckets (`rgss-*`) |
| SSM Parameter Store | Read `/sst/*`. Write only `/sst/bootstrap` and `/sst/passphrase/*` (a new stage). Secrets are set with `sst secret set` from the maintainer's account, not from CI |
| Lambda, CloudWatch Logs | All, in `ap-southeast-1` only |
| SQS, DynamoDB | The ISR revalidation queues and tables (`rgss-*`) |
| CloudFront, CloudFront KeyValueStore, ACM | All (global) |
| SNS, CloudWatch alarms | `rgss-*` topics and alarms, for the production alarms (#197) |
| IAM | Role management on roles only, `iam:PassRole` to Lambda only, and attaching only `AWSLambdaBasicExecutionRole` |
| KMS | Encrypt, decrypt and grants only through Lambda and SSM |
| ECR | Describe and create the SST bootstrap repository |

Explicitly denied: any change to `rgss-github-deploy` itself or to service-linked roles. Not
granted at all, among others: IAM users, access keys and policies, EC2, RDS, Secrets Manager,
other S3 buckets, Organizations and billing.

`aws iam simulate-custom-policy` checked 44 cases on 05/12/2026: the deploy actions listed
above against the real resource ARNs are allowed, and the escalation and out-of-scope actions
are denied.

**Residual risk.** A workflow holding these credentials can still put an inline policy on a
function role, pass that role to Lambda and run code with it. Closing that needs a
permissions boundary on every role SST creates: a `$transform` on `aws.iam.Role` in
`sst.config.ts`, a boundary policy, and a condition here requiring it. That is the next step
after this policy has run through two deploys.

**When a deploy fails with `AccessDenied`**, the error names the action and resource. Add the
narrowest statement that covers it, then deploy again. New SST components (a queue, a cron, a
bucket) usually need their service added here first.

## Apply

As an administrator (not the deploy role):

```bash
aws iam update-assume-role-policy --role-name rgss-github-deploy \
  --policy-document file://infra/aws/oidc-trust.json
aws iam put-role-policy --role-name rgss-github-deploy \
  --policy-name rgss-deploy --policy-document file://infra/aws/deploy-policy.json
aws iam detach-role-policy --role-name rgss-github-deploy \
  --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

Apply the trust policy and the permissions policy as separate steps, each followed by a
deploy, so a failure points at one change. Two consecutive deploys must succeed under the
narrowed policy, one of them touching DNS or certificates (#203).

**Roll back** by attaching `AdministratorAccess` again:

```bash
aws iam attach-role-policy --role-name rgss-github-deploy \
  --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

## Credential rotation

The Cloudflare token `CLOUDFLARE_API_TOKEN` (Zone Read and DNS Edit on `theroyalglow.in` only)
is rotated when it may have been exposed, and at least every 12 months: create the
replacement, set the secret with `gh secret set CLOUDFLARE_API_TOKEN`, deploy, then revoke the
old token. The deploy role has no long-lived keys to rotate.
