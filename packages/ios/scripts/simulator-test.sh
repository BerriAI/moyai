#!/bin/sh
# Builds the app, starts a Moyai server in dev mode, and runs the unit and UI tests on an iPhone simulator,
# recording the UI test to build/demo.mov. Needs macOS with Xcode, XcodeGen and Node.js 22.
# Run from packages/ios after `npm ci --include=dev && npm run build` at the repository root.
set -eu
cd "$(dirname "$0")/.."
ROOT=$(cd ../.. && pwd)
OUT=build
PORT=${MOYAI_TEST_PORT:-8787}
DEVICE_NAME=${MOYAI_TEST_DEVICE:-iPhone 16 Pro}
mkdir -p "$OUT"

echo "Starting Moyai on port $PORT"
MOYAI_TEMPORAL_ENABLED=false MOYAI_CHECKPOINT_STORAGE=local PORT=$PORT node "$ROOT/packages/server/dist/index.js" > "$OUT/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -fs "http://localhost:$PORT/api/health" > /dev/null && break; sleep 1; done
curl -fs "http://localhost:$PORT/api/health"; echo

# Seal a fresh fixture with the server's current code, so a protocol change fails here.
(cd "$ROOT" && node --import tsx packages/ios/scripts/sign-in-fixture.ts) > MoyaiTests/sign-in-fixture.json

xcodegen generate
UDID=$(xcrun simctl list devices available -j | python3 -c "
import json, sys
devices = [d for runtime, ds in json.load(sys.stdin)['devices'].items() if 'iOS' in runtime for d in ds]
match = [d for d in devices if d['name'] == '$DEVICE_NAME'] or [d for d in devices if d['name'].startswith('iPhone')]
print(match[-1]['udid'])")
echo "Simulator $UDID"
# Show the on-screen keyboard, as on a phone.
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b
xcrun simctl status_bar "$UDID" override --time 9:41 --dataNetwork wifi --wifiBars 3 --cellularBars 4 --batteryState charged --batteryLevel 100

DESTINATION="platform=iOS Simulator,id=$UDID"
xcodebuild build-for-testing -project Moyai.xcodeproj -scheme Moyai -destination "$DESTINATION" -derivedDataPath "$OUT/DerivedData" -quiet

# xcodebuild passes TEST_RUNNER_-prefixed environment variables on to the tests.
STATUS=0
TEST_RUNNER_MOYAI_TEST_SERVER="http://localhost:$PORT" xcodebuild test-without-building -project Moyai.xcodeproj -scheme Moyai \
  -destination "$DESTINATION" -derivedDataPath "$OUT/DerivedData" -only-testing:MoyaiTests -resultBundlePath "$OUT/unit.xcresult" \
  || STATUS=$?

xcrun simctl spawn "$UDID" log stream --style compact --predicate 'process == "Moyai"' > "$OUT/app.log" 2>&1 &
LOGGER=$!
rm -f "$OUT/demo.mov"
xcrun simctl io "$UDID" recordVideo --codec h264 --force "$OUT/demo.mov" &
RECORDER=$!
sleep 2
TEST_RUNNER_MOYAI_VARIANT="${MOYAI_VARIANT:-}" TEST_RUNNER_MOYAI_TEST_SERVER_ADDRESS="http://localhost:$PORT" xcodebuild test-without-building -project Moyai.xcodeproj -scheme Moyai \
  -destination "$DESTINATION" -derivedDataPath "$OUT/DerivedData" -only-testing:MoyaiUITests -resultBundlePath "$OUT/ui.xcresult" \
  || STATUS=$?
sleep 1
kill -INT $RECORDER 2>/dev/null || true
wait $RECORDER || true
kill $LOGGER 2>/dev/null || true
# Keep crash reports from the app for the uploaded results.
mkdir -p "$OUT/crashes"
find "$HOME/Library/Logs/DiagnosticReports" -name 'Moyai*' -newer "$OUT/server.log" -exec cp {} "$OUT/crashes/" \; 2>/dev/null || true
exit $STATUS
