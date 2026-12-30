param appName string
param postgresHost string
param location string
param deploymentPrincipalId string
param ownerObjectIds array = []

@secure()
param databasePassword string

@secure()
param websitePassword string

var vaultName = '${appName}-vault'
var ownerPolicies = [for ownerId in ownerObjectIds: {
  tenantId: tenant().tenantId
  objectId: ownerId
  permissions: {
    secrets: ['get', 'list', 'set']
  }
}]

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: '${appName}-plan'
  location: location
  kind: 'linux'
  sku: {
    name: 'B1'
    tier: 'Basic'
    capacity: 1
  }
  properties: {
    reserved: true
  }
}

resource app 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  kind: 'app,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|24-lts'
      alwaysOn: true
      webSocketsEnabled: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      appCommandLine: 'npm start'
      appSettings: [
        {
          name: 'NODE_ENV'
          value: 'production'
        }
        {
          name: 'APP_ORIGIN'
          value: 'https://${appName}.azurewebsites.net'
        }
        {
          name: 'SCM_DO_BUILD_DURING_DEPLOYMENT'
          value: 'false'
        }
        {
          name: 'PGHOST'
          value: postgresHost
        }
        {
          name: 'PGPORT'
          value: '5432'
        }
        {
          name: 'PGDATABASE'
          value: 'wordconn'
        }
        {
          name: 'PGUSER'
          value: 'wordconnadmin'
        }
        {
          name: 'PGPASSWORD'
          value: databasePassword
        }
        {
          name: 'WORDCONN_ACCESS_PASSWORD'
          value: '@Microsoft.KeyVault(SecretUri=https://${vaultName}.vault.azure.net/secrets/website-password/)'
        }
      ]
    }
  }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: vaultName
  location: location
  properties: {
    tenantId: tenant().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: false
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    accessPolicies: concat([
      {
        tenantId: tenant().tenantId
        objectId: app.identity.principalId
        permissions: {
          secrets: ['get']
        }
      }
      {
        tenantId: tenant().tenantId
        objectId: deploymentPrincipalId
        permissions: {
          secrets: ['get', 'list']
        }
      }
    ], ownerPolicies)
  }
}

resource websiteSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'website-password'
  properties: {
    value: websitePassword
  }
}
