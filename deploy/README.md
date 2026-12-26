# Back up, restore and roll back on Kubernetes

The volume is copied while the server is stopped. The archive holds Slack tokens and messages. Keep
it private. These commands start a temporary pod on the volume.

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

Then remove the pod and start the server.

```sh
kubectl -n orca-connector delete pod orca-connector-backup
kubectl -n orca-connector scale deploy/orca-connector --replicas=1
```

The data from before stays on the volume as `/data/private-before-<time>`, with its Slack tokens and
messages. Once the server works, delete it:

```sh
kubectl -n orca-connector exec deploy/orca-connector -c connector -- sh -c 'rm -rf /data/private-before-*'
```
