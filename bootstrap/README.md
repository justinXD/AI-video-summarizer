# Bootstrap OIDC de GitHub Actions

`github-oidc-stack.ts` crea, una sola vez, el proveedor OIDC de GitHub y el rol de despliegue (Requirements 15.1, 15.2). Es una app CDK separada (`bootstrap/app.ts`) y no se registra en `bin/app.ts`.

## Qué crea

- Proveedor OIDC `token.actions.githubusercontent.com` (audiencia `sts.amazonaws.com`). Si la cuenta ya tiene uno, se reutiliza con `existingOidcProviderArn`.
- Rol IAM asumible solo con `aud = sts.amazonaws.com` y `sub = repo:<owner>/<repo>:environment:<environment>`. Los parámetros se validan y no admiten comodines.
- Política única: `sts:AssumeRole` sobre `cdk-<qualifier>-{deploy,file-publishing,image-publishing,lookup}-role-<account>-<region>`. Sin permisos directos sobre recursos ni credenciales de larga duración.
- Salida `DeployRoleArn`: valor de `role-to-assume` en `deploy.yml`.

## Despliegue (administrador, una vez, después de `cdk bootstrap`)

```sh
npx cdk deploy --app "npx tsx bootstrap/app.ts" GithubOidcStack \
  -c githubOwner=<ORG> -c githubRepo=<REPO> -c githubEnvironment=deploy \
  [-c cdkQualifier=hnb659fds] [-c existingOidcProviderArn=<ARN>]
```

Región fija `us-east-1`; la cuenta sale de `CDK_DEFAULT_ACCOUNT`.
