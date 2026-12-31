# Azure hosting

WordConn runs on one Linux B1 App Service instance in **West US 3** and a
PostgreSQL 16 B1ms Flexible Server in **Canada Central**, under `rg-wordconn`.
The subscription rejected PostgreSQL in West US 3 and permits zero B1 app
instances in Canada Central. Matching the regions therefore needs a quota or
availability change. Cross-region requests add latency and may add transfer costs.

The initial observed estimates were approximately $12/month for the app plan
and $16/month for PostgreSQL, including 32 GiB storage. These are not price
guarantees. Check current Azure pricing and the terms of any subscription
credit before provisioning. Budget alerts do not cap spending.

## Deployment identity

A user-assigned managed identity, `wordconn-github`, trusts this repository's
`main` branch through GitHub OpenID Connect. No Azure password or client secret
is stored in GitHub. Its Contributor role is scoped to the project's resource
group, not the subscription.

Repository Actions variables:

| Variable | Value |
|---|---|
| `AZURE_CLIENT_ID` | Deployment identity's client ID |
| `AZURE_TENANT_ID` | Subscription tenant ID |
| `AZURE_SUBSCRIPTION_ID` | Target subscription ID |
| `AZURE_RESOURCE_GROUP` | `rg-wordconn` |
| `AZURE_WEBAPP_NAME` | `wordconn` |
| `AZURE_POSTGRES_HOST` | Actual database hostname, such as `wordconn-data-ca.postgres.database.azure.com` |

`AZURE_LOCATION` can pin subsequent provisioning to the successful region. When
West US 3 fails, the fallback uses a fresh `-ca` server name because Azure can
retain a failed name's original location even after its resource returns 404.
After a fallback, keep `AZURE_POSTGRES_HOST` aligned with the resulting server.
`AZURE_APP_LOCATION` overrides the app region separately; the current value is
`westus3`, while `AZURE_LOCATION` is `canadacentral`.

When renaming a repository, update the identity's federated subject to match the
exact subject emitted by GitHub. Some repositories include numeric owner and
repository IDs in that string. Do not assume the older name-only format works.

## Provision and deploy

The resource group and deployment identity must already exist and be authorized.
Under **Actions > Deploy to Azure**, run the workflow on `main` with **provision**
enabled for the first deployment. This creates **paid resources** from
`infra/main.bicep`: the hosting plan, web app, PostgreSQL server, and database.

The workflow generates a database password, masks it in logs, and stores it in
Azure app settings. On a retry it reuses the existing database password. It restricts
database firewall rules to the app's current outbound IP addresses. It does not
enable access from the entire internet or all Azure services.

Website password protection is deferred. Deployments default its switch to off;
visitors can access the game without signing in.
Never use the database administrator password as a shared website password.

## Enable the prepared website password later

The Key Vault `wordconn-vault` is retained. It has small usage-based operation
charges. Keeping it does not enable website protection.

Deployment keeps the vault, app identity permission, and Key Vault reference
configured even while protection is off. No website password is generated or
required in open-access mode.

1. In **Key Vault > Secrets**, create or update `website-password` with a
   separate strong shared password (at least 16 characters).
2. Ensure **App Service > Identity > System assigned** is On, and its identity
   has **Get** secret permission in the vault's access policies.
3. In **App Service > Environment variables**, confirm
   `WORDCONN_ACCESS_PASSWORD` with value
   `@Microsoft.KeyVault(SecretUri=https://wordconn-vault.vault.azure.net/secrets/website-password/)`.
4. Set `WORDCONN_REQUIRE_PASSWORD` to `true`, then Apply/Save and restart.

The app refuses startup if protection is enabled but the secret is missing or
the Key Vault reference is unresolved. Set `WORDCONN_REQUIRE_PASSWORD=false`
to reopen it. Regular code deployments preserve this switch.
The **Lock site** button appears only while protection is enabled. The same
browser stays unlocked for up to one year, renewing on return visits. Clearing
cookies, changing devices, locking the site, or rotating the password requires
sign-in again. Azure may cache Key Vault references; refresh app-setting secret
references and restart after rotation.
Deployment smoke checks detect this switch and sign in with the Key Vault
secret when needed, without printing it. The deployment identity has secret
read permission for that check.

Subsequent code deployments leave **provision** disabled. They build and check
the app, sign in through OIDC, configure the existing site, deploy its package,
and verify the live catalog and a separate four-seat game. Pushes run checks but
do not deploy automatically.

The first startup creates the SQL catalog and imports the packaged data.
Imports are transactional and checksum-versioned. See [catalog maintenance](catalog.md).
The app stops startup if the database or import fails; production never silently
falls back to file storage.

## Operations

Keep the plan at **one instance and one Node process**. This version does not
support multiple workers, autoscaling, or overlapping writable deployment slots.

Always On, WebSockets, HTTPS, TLS 1.2+, and the `npm start` command are configured
by deployment. `APP_ORIGIN` must exactly match the public HTTPS origin, without
a trailing slash. Update it when adding a custom domain.

After changing the App Service plan, recheck outbound addresses and database
firewall rules. Current IPs suffice for the fixed single-instance plan; a plan
or networking change may require new rules.

App settings contain credentials. Do not share screenshots of their values.
For wider use, use a dedicated database role or managed-identity database
authentication rather than the initial database administrator login.

Review **Cost Management > Cost analysis** and configure budget alerts. Storage,
backups, network transfers, and logs can add charges.

To delete the app permanently, first inspect the resource group and confirm all
resources are disposable. Deleting the group deletes its app, plan, identity,
database, and saved games. To delete only a web app while retaining an empty
plan, use `az webapp delete --keep-empty-plan`.
