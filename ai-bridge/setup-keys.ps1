# APS AI Bridge - enter API keys securely.
# Run it yourself in PowerShell (keys are typed here, never shown or sent anywhere else):
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\APS-AI-Bridge\setup-keys.ps1"
# Keys are encrypted with Windows DPAPI: only your Windows account on this PC can decrypt them.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $PSScriptRoot 'secrets'
$file = Join-Path $dir 'keys.dpapi.json'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

function Read-Secret([string]$label) {
  $s = Read-Host -AsSecureString $label
  if ($s.Length -eq 0) { return $null }
  return $s
}
function Plain([System.Security.SecureString]$s) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

$old = $null
if (Test-Path $file) { $old = Get-Content $file -Raw | ConvertFrom-Json }

Write-Host ''
Write-Host 'APS AI Bridge - API key setup' -ForegroundColor Cyan
Write-Host 'Typing is hidden. Press Enter on an empty prompt to keep the saved value.'
Write-Host ''

$oa = Read-Secret 'OpenAI API key (from platform.openai.com > API keys)'
$an = Read-Secret 'Anthropic API key (from console.anthropic.com > API keys)'

$enc = @{}
if ($oa) { $p = Plain $oa; if ($p -notmatch '^sk-') { Write-Host 'Warning: OpenAI keys usually start with sk-' -ForegroundColor Yellow }; $enc.openai = ConvertFrom-SecureString $oa } elseif ($old) { $enc.openai = $old.openai }
if ($an) { $p = Plain $an; if ($p -notmatch '^sk-ant-') { Write-Host 'Warning: Anthropic keys usually start with sk-ant-' -ForegroundColor Yellow }; $enc.anthropic = ConvertFrom-SecureString $an } elseif ($old) { $enc.anthropic = $old.anthropic }
$p = $null

# Show which OpenAI chat models this key can use (model names only, no key shown).
$model = if ($old) { $old.openai_model } else { '' }
if ($enc.openai) {
  try {
    $k = Plain (ConvertTo-SecureString $enc.openai)
    $r = Invoke-RestMethod -Uri 'https://api.openai.com/v1/models' -Headers @{ Authorization = "Bearer $k" } -TimeoutSec 20
    $k = $null
    $ids = $r.data.id | Where-Object { $_ -match '^(gpt|o\d|chatgpt)' -and $_ -notmatch '(audio|realtime|transcribe|tts|image|search|embedding|instruct)' } | Sort-Object
    Write-Host ''
    Write-Host 'OpenAI accepted the key. Chat models available to it:' -ForegroundColor Green
    $ids | ForEach-Object { Write-Host "  $_" }
  } catch {
    $k = $null
    Write-Host "Could not list OpenAI models: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}
Write-Host ''
$m = Read-Host "OpenAI model to use for ChatGPT$(if ($model) { " [current: $model]" })"
if ($m) { $model = $m.Trim() }

$out = [ordered]@{ openai = $enc.openai; anthropic = $enc.anthropic; openai_model = $model; saved = (Get-Date).ToString('s') }
$out | ConvertTo-Json | Set-Content -Path $file -Encoding UTF8
Write-Host ''
Write-Host "Saved (encrypted) to $file" -ForegroundColor Green
Write-Host "OpenAI key: $(if ($enc.openai) {'saved'} else {'MISSING'})   Anthropic key: $(if ($enc.anthropic) {'saved'} else {'MISSING'})   OpenAI model: $(if ($model) {$model} else {'MISSING'})"
Write-Host 'Next: tell Claude the keys are saved.'
