# Azure setup

Target: one Linux App Service instance and Azure Database for PostgreSQL Flexible
Server in **West US 2**, in the existing `rg-team-codenames` group.

Nothing in this repository automatically creates billable Azure resources.
Deployment is manual through GitHub Actions after setup.

## Before creating resources

Check your organization's rules and the terms of your Visual Studio benefit.
Visual Studio credits generally have development/test restrictions; do not assume
they cover a public production service.

Price a **Linux B1 App Service plan** and a **burstable Standard_B1ms PostgreSQL
server with 32 GiB storage and seven-day backups** in West US 2 using the Azure
pricing calculator. Check subscription quotas and regional SKU availability.
These are starting sizes, not a quoted monthly price or a guarantee of capacity.

Set subscription budget alerts at $75, $100, and $125 in **Cost Management >
Budgets**. Alerts do not cap spending. Check whether this subscription has a
spending limit before proceeding. PostgreSQL storage and backups can still cost
money while compute is stopped.

## 1. Choose names

Run commands in Azure Cloud Shell (Bash). Keep this shell open through database
setup; variables and temporary files do not survive an ephemeral session.

```bash
RG=rg-team-codenames
LOCATION=westus2
APP_NAME=codenames-lite-choose-a-unique-suffix
PLAN_NAME=codenames-lite-plan
PG_SERVER="${APP_NAME}-db"
PGUSER=codenamesadmin
PGDATABASE=codenames
export PGUSER PGDATABASE

az account show --query '{subscription:name,state:state}' -o table
az group show --name "$RG" --query '{name:name,location:location}' -o table
az webapp list-runtimes --os linux -o table
```

Replace the app name before running. App and PostgreSQL names must be globally
unique. Confirm `NODE:24-lts` is listed. Do not reuse the following create commands
to modify an existing app or database without reviewing its settings.

## 2. Create the web app

These commands begin creating **paid resources**:

```bash
az appservice plan create --name "$PLAN_NAME" --resource-group "$RG" \
  --location "$LOCATION" --sku B1 --is-linux --number-of-workers 1 -o none

az webapp create --name "$APP_NAME" --resource-group "$RG" \
  --plan "$PLAN_NAME" --runtime "NODE:24-lts" -o none

az webapp update --name "$APP_NAME" --resource-group "$RG" \
  --https-only true -o none

az webapp config set --name "$APP_NAME" --resource-group "$RG" \
  --always-on true --web-sockets-enabled true --ftps-state Disabled \
  --min-tls-version 1.2 --startup-file "npm start" -o none

APP_HOST=$(az webapp show --name "$APP_NAME" --resource-group "$RG" \
  --query defaultHostName -o tsv)
```

Keep the plan at one instance. Do not enable autoscaling or multiple Node workers.
The app's room locks and WebSocket connections are process-local.

## 3. Create PostgreSQL

Choose a unique, strong database administrator password. `read -s` hides it;
do not paste it in chat, save it in source, enable shell tracing, or print command
environment variables.

```bash
read -rs -p "Database admin password: " PGPASSWORD
echo
export PGPASSWORD

az postgres flexible-server create --resource-group "$RG" \
  --name "$PG_SERVER" --location "$LOCATION" \
  --admin-user "$PGUSER" --admin-password "$PGPASSWORD" \
  --version 16 --tier Burstable --sku-name Standard_B1ms \
  --storage-size 32 --backup-retention 7 \
  --high-availability Disabled --public-access None --yes -o none

az postgres flexible-server db create --resource-group "$RG" \
  --server-name "$PG_SERVER" --database-name "$PGDATABASE" -o none
```

Allow only the app's possible outbound IPs, not all Azure services or the internet:

```bash
OUTBOUND_IPS=$(az webapp show --name "$APP_NAME" --resource-group "$RG" \
  --query possibleOutboundIpAddresses -o tsv)
test -n "$OUTBOUND_IPS" || { echo "No outbound IPs found. Stop setup."; false; }

IFS=',' read -ra IPS <<< "$OUTBOUND_IPS"
for IP in "${IPS[@]}"; do
  az postgres flexible-server firewall-rule create --resource-group "$RG" \
    --name "$PG_SERVER" --rule-name "app-${IP//./-}" \
    --start-ip-address "$IP" --end-ip-address "$IP" -o none
done

PGHOST=$(az postgres flexible-server show --resource-group "$RG" \
  --name "$PG_SERVER" --query fullyQualifiedDomainName -o tsv)
export PGHOST
```

Changing the App Service plan or networking can change outbound IPs. Update
firewall rules before such changes. A private endpoint is an alternative but is
not part of this initial, low-cost setup.

For regular use, create a dedicated login limited to the `codenames` database
instead of storing the database administrator login in the app. It needs
`CONNECT` on that database, `USAGE` and `CREATE` on its schema, and ownership of
the `rooms` table it creates. Update `PGUSER` and `PGPASSWORD` to that login before
the next step. This can be done from an authorized SQL client; do not open a
database firewall rule to the entire internet to do it.

## 4. Set server configuration

This writes credentials to a temporary file with owner-only permissions, sends
them to Azure app settings without printing them, then removes the file.
Never commit that file. App Service settings are encrypted at rest; use Key
Vault references if your organization's policy requires them.

```bash
export APP_HOST
SETTINGS_FILE=$(mktemp)
chmod 600 "$SETTINGS_FILE"
python3 - "$SETTINGS_FILE" <<'PY'
import json
import os
import sys

settings = {
    "NODE_ENV": "production",
    "APP_ORIGIN": "https://" + os.environ["APP_HOST"],
    "SCM_DO_BUILD_DURING_DEPLOYMENT": "false",
    "PGHOST": os.environ["PGHOST"],
    "PGPORT": "5432",
    "PGDATABASE": os.environ["PGDATABASE"],
    "PGUSER": os.environ["PGUSER"],
    "PGPASSWORD": os.environ["PGPASSWORD"],
}
with open(sys.argv[1], "w") as file:
    json.dump(settings, file)
PY

az webapp config appsettings set --resource-group "$RG" --name "$APP_NAME" \
  --settings "@$SETTINGS_FILE" -o none
rm -f "$SETTINGS_FILE"
unset PGPASSWORD
```

TLS certificate verification is always enabled for PostgreSQL. Do not disable it
to work around connection errors. The app creates its `rooms` table at startup
and fails to start if PostgreSQL is unavailable; there is no production
file-storage fallback.

## 5. Connect GitHub deployment

Use OpenID Connect (OIDC), not a publish-profile password. Creating an Entra app
and assigning a resource-group role may require an administrator.

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)
CLIENT_ID=$(az ad app create --display-name codenames-lite-github --query appId -o tsv)
az ad sp create --id "$CLIENT_ID" -o none
RG_ID=$(az group show --name "$RG" --query id -o tsv)
az role assignment create --assignee "$CLIENT_ID" --role "Website Contributor" \
  --scope "$RG_ID" -o none

az ad app federated-credential create --id "$CLIENT_ID" --parameters '{
  "name": "github-main",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:upasnarayan/codenames-lite:ref:refs/heads/main",
  "audiences": ["api://AzureADTokenExchange"]
}' -o none

printf 'AZURE_CLIENT_ID=%s\nAZURE_TENANT_ID=%s\nAZURE_SUBSCRIPTION_ID=%s\nAZURE_WEBAPP_NAME=%s\n' \
  "$CLIENT_ID" "$TENANT_ID" "$SUBSCRIPTION_ID" "$APP_NAME"
```

The four printed values are identifiers, not credentials. Add them as
**repository variables** under **Settings > Secrets and variables > Actions >
Variables**. Also add **AZURE_POSTGRES_HOST**, containing the actual PostgreSQL
hostname (for the current deployment,
`codenames-lite-data.postgres.database.azure.com`). No database password belongs
in GitHub variables.

A user-assigned managed identity with a federated credential can be used instead
of an Entra app registration. Use its client ID and tenant ID for the same
variables, the same repository/branch subject, and the same resource-group role.
That is how the current deployment identity is configured.

On a replacement web app, enter `PGUSER` and `PGPASSWORD` privately under
**Settings > Environment variables > App settings**, then apply the settings.
The deployment workflow checks that both are present without logging their
values. It configures HTTPS, Always On, WebSockets, startup, and the non-secret
database settings. It preserves an existing `APP_ORIGIN`; when missing, it uses
the app's actual HTTPS default hostname. This requires an existing Basic or
higher Linux App Service plan, with one instance.

Under **Actions > Deploy to Azure**, choose **Run workflow** on `main`.
The workflow builds, checks, packages production dependencies, signs in with
OIDC, configures the existing app, deploys, and checks `/api/health`. It does not
create a hosting plan or database, grant permissions, or change database firewall
rules. After recreating a hosting plan, recheck its outbound IPs against the
database firewall before deploying. Pushes run checks but do not deploy
automatically.

## 6. Check a deployed game

Open the app's HTTPS URL from **App Service > Overview > Default domain**.
Create a room and join from a separate browser profile or device. Test both
roles, a reveal, a refresh, and resuming a seat. Do not share a spymaster screen.
The health endpoint checks the running HTTP process, not ongoing database health.

Startup failure: check **App Service > Log stream**, PostgreSQL settings, and
firewall rules. Live updates failing: check WebSockets are enabled, the app is on
one instance, and `APP_ORIGIN` exactly matches the URL players use (no trailing
slash). When adding a custom domain, change `APP_ORIGIN` to its HTTPS origin.

## Costs and deletion

Review **Cost Management > Cost analysis** after deployment. Logs, database
storage, backups, networking, and other services can add charges.

To remove the app permanently, first confirm the resource group contains only
resources you intend to delete. Then delete **rg-team-codenames** in the portal.
This deletes the app, its plan, database, and all saved games in that group.
It does not delete the GitHub repository or the Entra deployment identity;
remove that identity and its role assignment separately if no longer used.
