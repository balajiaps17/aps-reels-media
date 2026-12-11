# APS AI Bridge - start the app (or check connections) with the encrypted keys.
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\APS-AI-Bridge\start-bridge.ps1"          # start, then open http://127.0.0.1:8787
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\APS-AI-Bridge\start-bridge.ps1" -Check   # one tiny test call to each API
# Keys are decrypted into this process's memory only; they are never written to disk in plain text or printed.
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\APS-AI-Bridge\start-bridge.ps1" -Verify  # full real verification (separate test database)
param([switch]$Check, [switch]$Verify)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$file = Join-Path $PSScriptRoot 'secrets\keys.dpapi.json'
if (-not (Test-Path $file)) { Write-Host 'No keys saved yet. Run setup-keys.ps1 first.' -ForegroundColor Yellow; exit 2 }
$s = Get-Content $file -Raw | ConvertFrom-Json
function Plain($enc) {
  if (-not $enc) { return $null }
  $sec = ConvertTo-SecureString $enc
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
# ChatGPT runs on the ChatGPT plan (Sign in with ChatGPT). The prepaid OpenAI
# API key is loaded only if APS_OPENAI_AUTH=api-key is set on purpose.
if ($env:APS_OPENAI_AUTH -eq 'api-key') { $env:OPENAI_API_KEY = Plain $s.openai }
$env:ANTHROPIC_API_KEY = Plain $s.anthropic
if ($s.openai_model) { $env:APS_OPENAI_MODEL = $s.openai_model }
# Use the real Anthropic endpoint even if another tool set a different base URL.
Remove-Item Env:ANTHROPIC_BASE_URL -ErrorAction SilentlyContinue
try {
  if ($Check) { & node --disable-warning=ExperimentalWarning scripts\live-check.js; exit $LASTEXITCODE }
  elseif ($Verify) { & node --disable-warning=ExperimentalWarning scripts\verify-real.js; exit $LASTEXITCODE }
  else { & node --disable-warning=ExperimentalWarning src\server.js }
} finally {
  Remove-Item Env:OPENAI_API_KEY, Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
}
