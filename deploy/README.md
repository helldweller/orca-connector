# Scrape metrics on Kubernetes

The Deployment enables `/metrics` on the pod's `metrics` port (TCP 9464). To scrape it, add the
following entry to the connector NetworkPolicy's `spec.ingress`. Replace the namespace and pod
label with those of your Prometheus pods.

```yaml
- from:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: monitoring
      podSelector:
        matchLabels:
          app.kubernetes.io/name: prometheus
  ports:
    - protocol: TCP
      port: 9464
```

Configure Prometheus to scrape the connector pod on the `metrics` port at `/metrics`, for example
with a PodMonitor. If Prometheus has an egress NetworkPolicy, allow it to reach the connector pod on
TCP 9464 as well.

# Back up, restore and roll back on Kubernetes

The image is published for `linux/amd64` and `linux/arm64`. If you pin a release such as `v0.1.0` in
`kubernetes.yaml`, use the same tag in the pod below. See [Releases](../README.md#releases) for the
tags.

The volume is copied while the server is stopped. The archive holds Slack tokens, GitHub tokens
and messages. Keep it private. These commands start a temporary pod on the volume.

```sh
kubectl -n orca-connector scale deploy/orca-connector --replicas=0 &&
kubectl -n orca-connector wait --for=delete pod -l app.kubernetes.io/name=orca-connector --timeout=90s &&
kubectl -n orca-connector apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: orca-connector-backup
spec:
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
    runAsGroup: 10001
    fsGroup: 10001
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: backup
      image: ghcr.io/helldweller/orca-connector:latest
      command: [sleep, "3600"]
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: { drop: [ALL] }
      volumeMounts: [{ name: data, mountPath: /data }]
  volumes:
    - name: data
      persistentVolumeClaim: { claimName: orca-connector-data }
EOF
kubectl -n orca-connector wait --for=condition=Ready pod/orca-connector-backup --timeout=90s &&
archive="orca-connector-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz" &&
(umask 077; kubectl -n orca-connector exec orca-connector-backup -- tar -C /data/private -czf - . > "$archive") &&
tar -tzf "$archive"
```

To restore instead, set `archive` to the file and run this while the same pod is running. It unpacks
into a new directory and replaces the current data only if the database there opens and passes its
check. Otherwise the current data stays as it was.

```sh
kubectl -n orca-connector exec -i orca-connector-backup -- sh -ec '
  cd /data
  trap "rm -rf /data/restore" EXIT
  rm -rf restore
  mkdir -m 0700 restore
  tar -C restore -xzf -
  test -s restore/orca-connector.db
  node -e "
    const db = new (require(\"node:sqlite\").DatabaseSync)(\"restore/orca-connector.db\")
    db.prepare(\"SELECT count(*) FROM bots\").get()
    if (db.prepare(\"PRAGMA integrity_check\").get().integrity_check !== \"ok\") process.exit(1)
  "
  mv private "private-before-$(date -u +%Y%m%dT%H%M%SZ)"
  mv restore private
  echo restored
' < "$archive"
```

It prints `restored` when done. To roll back a version, also put its old tag in both `image:` lines of
`kubernetes.yaml` and apply the file at the end, in place of the `scale` command.
The version before GitHub sign-in opens the same database and continues to reject suspended
computer tokens. They can be restored by signing in as an active member after upgrading again.
Membership checks pause during the rollback. Restoring an older backup restores the token and
membership state from the date of that backup.

Then remove the pod and start the server.

```sh
kubectl -n orca-connector delete pod orca-connector-backup
kubectl -n orca-connector scale deploy/orca-connector --replicas=1
```

The data from before stays on the volume as `/data/private-before-<time>`, with its Slack tokens,
GitHub tokens and messages. Once the server works, delete it.

```sh
kubectl -n orca-connector exec deploy/orca-connector -c connector -- sh -c 'rm -rf /data/private-before-*'
```

## GitHub sign-in

Create the OAuth app and configure its homepage and callback before starting the deployment.
See [GitHub sign-in for computer tokens](../README.md#github-sign-in-for-computer-tokens).

Put these three keys in a private environment file, replacing the example values with your OAuth
app's settings. Keep the file out of Git.

```dotenv
ORCA_CONNECTOR_GITHUB_CLIENT_ID=example-client-id
ORCA_CONNECTOR_GITHUB_CLIENT_SECRET=example-client-secret
ORCA_CONNECTOR_GITHUB_ORGS=example-org
```

```sh
kubectl -n orca-connector create secret generic orca-connector-github --from-env-file=github.env
kubectl -n orca-connector rollout restart deploy/orca-connector
```

The deployment reads the Secret when a pod starts. All three keys are required to enable sign-in.
If you restrict egress by destination, allow TCP 443 to `github.com` and `api.github.com` as well as
the Slack destinations. The included ingress-nginx configuration disables access logs to keep
OAuth callback codes out of them. A custom proxy log format must omit request query strings,
referrers, cookies and authorization headers.
