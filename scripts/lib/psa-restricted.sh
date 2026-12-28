# shellcheck shell=bash
# Pod Security Admission `restricted` helpers for the helm drill's `restricted`
# leg (#3733). Sourced, never executed. PSA is a PARTIAL proxy for OpenShift's
# restricted-v2 SCC: it checks the pod's securityContext fields, but it does not
# assign or validate a UID/fsGroup range. Tests: scripts/tests/psa-restricted.test.sh.

PSA_VERSION="${PSA_VERSION:-v1.31}"

# psa_enforce_namespace <namespace>: refuse violating pods, warn on violating
# workload objects (a Deployment is only warned about; its pods are refused).
psa_enforce_namespace() {
  kubectl label namespace "$1" --overwrite \
    pod-security.kubernetes.io/enforce=restricted \
    "pod-security.kubernetes.io/enforce-version=${PSA_VERSION}" \
    pod-security.kubernetes.io/warn=restricted \
    "pod-security.kubernetes.io/warn-version=${PSA_VERSION}"
}

# psa_assert_enforced <namespace> <image>: negative control. Without it a label
# that never took effect leaves every check in this leg passing vacuously.
psa_assert_enforced() {
  local out
  if out="$(kubectl run psa-violator --namespace "$1" --image="$2" --restart=Never \
    --dry-run=server 2>&1)"; then
    echo "FAIL: a pod with no securityContext was ADMITTED in $1; restricted is not enforced" >&2
    printf '%s\n' "$out" >&2
    return 1
  fi
  if ! grep -q 'violates PodSecurity "restricted' <<<"$out"; then
    echo "FAIL: the violating pod was refused, but not by PodSecurity restricted:" >&2
    printf '%s\n' "$out" >&2
    return 1
  fi
  echo "OK: restricted is enforced in $1 (violating pod refused)"
}

# psa_assert_admissible <namespace> <rendered.yaml>: server-side dry run of every
# rendered object. A violating bare Pod is refused (non-zero exit); a
# Deployment/StatefulSet/Job only raises a warning, so the warning fails too.
psa_assert_admissible() {
  local out
  if ! out="$(kubectl apply --namespace "$1" --dry-run=server -f "$2" 2>&1)"; then
    echo "FAIL: server-side dry run of $2 was refused:" >&2
    printf '%s\n' "$out" >&2
    return 1
  fi
  if grep -qE 'violates? PodSecurity' <<<"$out"; then
    echo "FAIL: $2 has workloads that violate PodSecurity restricted:" >&2
    grep 'PodSecurity' <<<"$out" >&2
    return 1
  fi
  echo "OK: every object in $2 is admissible under restricted"
}
