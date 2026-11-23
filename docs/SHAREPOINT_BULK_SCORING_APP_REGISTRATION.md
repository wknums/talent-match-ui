# Delegated Microsoft 365 bulk-scoring connector registration

**Document date**: 15 October 2026  
**Audience**: Microsoft Entra and Microsoft 365 administrators  
**Implementation status**: Stack B code, infrastructure, and automated validation are implemented;
the distinct live gate T099 and B-GATE T100 are still pending. Stack A runtime work remains blocked
until B-GATE passes. This document does not assert production approval.  
**Contract**: [`specs/001-sharepoint-bulk-scoring/contracts/openapi.yaml`](../specs/001-sharepoint-bulk-scoring/contracts/openapi.yaml)

For manual tenant setup, consent, user/folder access, and deployment without a
tenant-admin Terraform operator, use the
[Microsoft 365 administrator runbook](./M365_ADMIN_SHAREPOINT_BULK_SCORING_GUIDE.md).

Stack B uses one separate confidential, multi-tenant Microsoft 365 connector. It is not the
product sign-in/API application. A recruiter completes authorization code + PKCE for one work or
school SharePoint or OneDrive folder journey. The background worker can continue only through the
encrypted connection/request-bound delegated token cache.

There is no application-only reader, `Sites.Selected`, per-site grant, source tenant/host/root
allow-list, same/cross-tenant selector, product-token OBO exchange, client password, client
certificate, SAS URL, or fallback identity.

## Registration contract

Terraform in `infra/terraform/modules/foundation/entra` creates or adopts exactly one connector
when `MICROSOFT365_SOURCE_MODE=graph`:

- `sign_in_audience = "AzureADMultipleOrgs"`;
- exact **Web** callback URIs from the environment-owned
  `MICROSOFT365_SOURCE_REDIRECT_URIS` value;
- delegated Microsoft Graph `Files.Read.All` and `Sites.Read.All` scope declarations only;
- one reviewed federated identity credential for each trusted hosting managed identity;
- no Microsoft Graph application `Role`, password, or certificate.

OpenID Connect scopes `openid profile offline_access` are requested by the runtime authorization
flow; they are not Microsoft Graph application permissions.

## Environment-owned values

Copy an `.env_*.example` file to its ignored counterpart and populate these values there. Never
commit concrete client IDs, tenant values, callback hosts, authority/Graph endpoints, key URIs, or
publisher assertions.

```text
MICROSOFT365_SOURCE_MODE=graph
PRODUCT_ENVIRONMENT=
MICROSOFT365_SOURCE_PUBLISHER_VERIFIED=
MICROSOFT365_SOURCE_REUSE=
MICROSOFT365_SOURCE_CLIENT_ID=
MICROSOFT365_SOURCE_REDIRECT_URIS=
MICROSOFT365_SOURCE_CALLBACK_PATH=
MICROSOFT365_SOURCE_ADMIN_CONSENT_CALLBACK_PATH=
MICROSOFT365_SOURCE_AUTHORITY=
MICROSOFT365_SOURCE_SCOPES=
MICROSOFT_GRAPH_BASE_URI=
AZ_KEY_VAULT_ENABLED=TRUE
AZ_KEY_VAULT_REUSE=
BULK_AUTH_KEY_NAME=
```

The authority must select organizational accounts in Microsoft commercial cloud. The application
callback paths are local paths. Terraform passes the shared connector client-ID output to Stack B;
an operator may supply the same value when adopting a reviewed existing registration.

## Key protection

The shared Terraform deployment creates or reuses a Key Vault and creates an RSA wrapping key when
the connector is enabled. `infra/scripts/deploy.sh` passes the versionless key URI from the shared
Terraform output to Stack B as `BULK_AUTH_KEY_URI`; do not hand-enter that runtime value in the
standard Terraform workflow. Hosting managed identities receive `Key Vault Crypto User` only at
that key scope. Creating those role assignments requires the deployment identity to have
role-assignment write permission at the key scope. The connector itself has no password or
certificate. Local mock mode may use `BULK_AUTH_DEV_KEY_PATH`; Production rejects it.

## Publisher activation gate

The current runtime uses a nonblank `PRODUCT_ENVIRONMENT` for the publisher gate.
Otherwise it falls back to `ASPNETCORE_ENVIRONMENT`, then `DOTNET_ENVIRONMENT`,
and defaults to `Production`. Therefore:

- Without an explicit product environment, a standard App Service deployment
  evaluates the gate as Production.
- Production requires `MICROSOFT365_SOURCE_PUBLISHER_VERIFIED=true` and otherwise fails closed
  before connection state, code redemption, token acquisition, Graph, or source access.
- Controlled Development/QA may use an absent/false assertion when the product
  environment is explicitly `Development` or `QA`. Set `PRODUCT_ENVIRONMENT` for
  that controlled rollout; do not change the ASP.NET hosting environment or
  relabel a production deployment to bypass publisher verification.
- Source tenant/account/host/site/drive/folder is never a gate input.

Publisher verification and publisher-domain verification remain mandatory operator evidence before
broad release. Source-tenant policy may separately require administrator consent; consent does not
bypass the publisher gate.

## Current runtime limitation

`BULK_ADMISSION_HMAC_KEY_URI` remains present in the environment templates and is parsed into
`BulkScoringOptions`, but the current service registration uses a process-local random admission
HMAC key instead of resolving that URI. Do not treat the URI as an active cross-instance key
control until the runtime wiring is completed and revalidated. This limitation, together with the
pending live gate, prevents this document from serving as production approval.

## Local validation

These commands inspect repository intent only and do not access a tenant:

```powershell
node infra/terraform/tests/assert-source-connector.mjs
node infra/terraform/tests/assert-no-legacy-sharepoint-access.mjs
terraform fmt -check -recursive infra/terraform
terraform -chdir=infra/terraform/live/shared validate
terraform -chdir=infra/terraform/live/stack-b validate
pwsh -NoProfile -File infra/terraform/tests/validate-stack-b-roots.ps1
dotnet test dotnet/TalentMatch.slnx --filter "FullyQualifiedName~Microsoft365PublisherGateTests"
```

Do not treat these checks as deployed registration proof. The first live gate is T099 and requires
an authorized operator to perform the distinct browser→API→worker journey and capture only
sanitized assertions. It is intentionally not run as part of local implementation.

## Sanitized deployment evidence

The release operator must prove commercial cloud, `AzureADMultipleOrgs`, verified publisher/domain,
exact reviewed Web callbacks, delegated `Scope` entries only, no app-role assignment, no
password/key credential, and reviewed managed-identity federation. Evidence may record field
names, booleans, counts, classifications, tool versions, UTC times, and redacted hashes. It must
not record tokens, tenant/subscription/object IDs, concrete resource names, callback hosts,
managed-identity subjects, source URLs/names, fingerprints, or content.
