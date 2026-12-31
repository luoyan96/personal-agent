import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const retention = 'site-release-retention.py'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export function enableSiteRetention(publisher, source) {
  const sha = sha256(source)
  const target = `/opt/research-openim/ops/site-retention-${sha.slice(0, 12)}.py`
  const helper = `\nretain_installers() {
  if sha256sum -c --status <<<'${sha}  ${target}'; then
    timeout 240s python3 '${target}' --apply "$rev" "$win" "$old" "$priorindexsha" "$oldsha" && return
  fi
  echo 'SITE_RETENTION deferred' >&2
}
`
  const setup = `#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
target='${target}'
ops=\${target%/*}
[[ $(id -u) == 0 && $(realpath -e "$ops") == "$ops" ]]
temporary=$(mktemp "$ops/.site-retention.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
base64 -d > "$temporary" <<'PAYLOAD'
${source.toString('base64').match(/.{1,96}/g).join('\n')}
PAYLOAD
printf '%s  %s\\n' '${sha}' "$temporary" | sha256sum -c --quiet
mv -fT -- "$temporary" "$target"
`
  const lock = 'exec 9<>/opt/research-openim/ops/acceptcat-deploy.lock\nflock -w 60 9\n'
  const receipt = String.raw`printf '%s %s %s %s\n' "$rev" "$indexsha" "$winbytes" "$winsha" > success` + '\n'
  const success = /^( *)printf 'SITE[0-9]+_OK %s %s %s\\n' "\$rev" "\$winbytes" "\$winsha"$/gm
  const match = [...publisher.matchAll(success)]
  if (publisher.includes(helper)) {
    return { publisher, setup }
  }
  if (publisher.split(lock).length !== 2
      || publisher.split(receipt).length !== 2 || match.length !== 2
      || match[0].index < publisher.indexOf(lock) || match[1].index !== publisher.indexOf(receipt) + receipt.length
      || match[0][1] !== '  ' || match[1][1] !== '' || publisher.includes('retain_installers')) {
    throw new Error('Unsupported site publishing template. Check the lock, success receipt and publish paths.')
  }
  return {
    publisher: publisher.replace(success, (line, indent) => indent
      ? `${indent}retain_installers\n${line}`
      : `trap - EXIT\nretain_installers\n${line}`).replace(lock, `${helper}\n${lock}`),
    setup,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    throw new Error('Usage: node site-enable-retention.mjs <new private site tooling directory>')
  }
  const directory = resolve(process.argv[2])
  const publisher = join(directory, 'publish.sh')
  const changes = enableSiteRetention(readFileSync(publisher, 'utf8').replaceAll('\r\n', '\n'),
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), retention)))
  if (Buffer.from(changes.setup).toString('base64').length > 18_000) {
    throw new Error('Retention setup exceeds the Cloud Assistant command limit')
  }
  writeFileSync(join(directory, 'cloud-site-retention-setup.sh'), changes.setup)
  writeFileSync(publisher, changes.publisher)
}
