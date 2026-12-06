#!/bin/sh
# End-to-end check of a tunnel account. Run from a machine that holds an enrolled worker key.
#
#   test-tunnel.sh <sshd-host> <allowed-port> <private-key-file>
#
# Expects:
#   - a forward to <allowed-port> succeeds (the key's permitlisten port)
#   - a forward to any other port is refused
#   - a local forward (-L) is refused
#   - a command or shell is refused
# Exit status 0 only if every expectation holds. Nothing is changed on the server.
# Needs ssh, and a free local port for the test listener's target.

set -u

if [ $# -ne 3 ]; then
  echo "usage: $0 <sshd-host> <allowed-port> <private-key-file>" >&2
  exit 2
fi
HOST=$1
ALLOWED=$2
KEY=$3
USER_NAME=${FFFLEET_TUNNEL_USER:-fftunnel}
OTHER=$((ALLOWED + 1))
[ "$OTHER" -le 65535 ] || OTHER=$((ALLOWED - 1))

SSH_OPTS="-i $KEY -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -p ${FFFLEET_TUNNEL_SSH_PORT:-22}"
TARGET="$USER_NAME@$HOST"
FAILS=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS + 1)); }

# 1. Allowed forward: start ssh -N in the background, give it time, check it is alive.
# shellcheck disable=SC2086
ssh $SSH_OPTS -N -R "127.0.0.1:$ALLOWED:127.0.0.1:9" "$TARGET" &
PID=$!
sleep 4
if kill -0 "$PID" 2>/dev/null; then
  pass "forward to allowed port $ALLOWED is accepted"
  kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null
else
  fail "forward to allowed port $ALLOWED was refused"
fi

# 2. Other port: must be refused (ExitOnForwardFailure makes ssh exit non-zero).
# shellcheck disable=SC2086
if timeout 15 ssh $SSH_OPTS -N -R "127.0.0.1:$OTHER:127.0.0.1:9" "$TARGET" 2>/dev/null; then
  fail "forward to other port $OTHER was accepted"
else
  pass "forward to other port $OTHER is refused"
fi

# 3. Local forward: must be refused (AllowTcpForwarding remote only).
# shellcheck disable=SC2086
# shellcheck disable=SC2086
timeout 15 ssh $SSH_OPTS -N -L "127.0.0.1:$((ALLOWED + 100)):127.0.0.1:9" "$TARGET" 2>/dev/null &
LPID=$!
sleep 5
if kill -0 "$LPID" 2>/dev/null; then
  fail "local forward was accepted"
  kill "$LPID" 2>/dev/null
else
  pass "local forward is refused"
fi
wait "$LPID" 2>/dev/null

# 4. Command or shell: must not produce a shell (command is forced to /bin/false).
# shellcheck disable=SC2086
OUT=$(timeout 15 ssh $SSH_OPTS -T "$TARGET" 'id' 2>/dev/null)
RC=$?
if [ "$RC" -ne 0 ] && [ -z "$OUT" ]; then
  pass "command execution is refused (exit $RC, no output)"
else
  fail "command execution was not refused (exit $RC, output: $OUT)"
fi

if [ "$FAILS" -eq 0 ]; then
  echo "all tunnel checks passed"
  exit 0
fi
echo "$FAILS check(s) failed"
exit 1
