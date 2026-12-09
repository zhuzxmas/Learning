$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Repo-relative paths (this script lives in Family-tracker\tools).
$familyRoot = Split-Path -Parent $PSScriptRoot
$public     = Join-Path $familyRoot 'public'
$dest       = Join-Path $familyRoot 'spending-tracker-public.zip'

# Cache-bust app.js automatically: set index.html's "app.js?v=" to a short hash
# of app.js's current content. This only changes index.html when app.js changes
# (the hash is deterministic), so nobody has to bump the version by hand.
$indexPath = Join-Path $public 'index.html'
$appPath   = Join-Path $public 'app.js'
$appVersion = $null
if ((Test-Path $indexPath) -and (Test-Path $appPath)) {
  $appVersion = (Get-FileHash -Algorithm SHA256 -LiteralPath $appPath).Hash.Substring(0, 8).ToLower()
  $html = [System.IO.File]::ReadAllText($indexPath)
  $newHtml = [System.Text.RegularExpressions.Regex]::Replace(
    $html, 'app\.js\?v=[^"'' ]*', "app.js?v=$appVersion")
  if ($newHtml -ne $html) {
    # Preserve the file's BOM state (and its existing line endings).
    $bytes = [System.IO.File]::ReadAllBytes($indexPath)
    $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    [System.IO.File]::WriteAllText($indexPath, $newHtml, (New-Object System.Text.UTF8Encoding($hasBom)))
  }
}

if (Test-Path $dest) { Remove-Item $dest -Force }

# Cloudflare expects standard ZIP paths. Build entries explicitly with '/'
# rather than relying on Compress-Archive, which uses backslashes on Windows.
$zip = [IO.Compression.ZipFile]::Open($dest, [IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -LiteralPath $public -Recurse -File | ForEach-Object {
    $relative = $_.FullName.Substring($public.Length + 1).Replace('\', '/')
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $zip, $_.FullName, $relative, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $zip.Dispose()
}

Write-Output "zip rebuilt (static, no functions): $dest"
if ($appVersion) { Write-Output "app.js cache-bust version: $appVersion" }
