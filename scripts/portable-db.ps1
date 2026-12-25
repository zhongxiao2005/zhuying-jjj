param([Parameter(Mandatory)][ValidateSet('start','stop')] [string]$Action)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$bin = '.tools\pgsql\bin'
$data = '.pgdata'
$envFile = 'backend\.env'

# PostgreSQL 17's initdb on Windows decodes a non-ASCII install path as UTF-8.
# Use a per-user directory junction. The actual cluster stays in this project.
function Get-PortableRoot {
    if ($root -notmatch '[^\x00-\x7f]') { return $root }
    $digest = [Security.Cryptography.SHA256]::Create().ComputeHash(
        [Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))
    $id = [BitConverter]::ToString($digest).Replace('-', '').Substring(0, 12)
    $link = Join-Path $env:LOCALAPPDATA "Zhuying\pg-$id"
    if ($link -match '[^\x00-\x7f]') { throw 'Use a project directory with an ASCII path.' }
    if (!(Test-Path -LiteralPath $link)) {
        New-Item -ItemType Directory -Path (Split-Path $link) -Force | Out-Null
        New-Item -ItemType Junction -Path $link -Target $root | Out-Null
    }
    $item = Get-Item -LiteralPath $link
    if ($item.LinkType -ne 'Junction' -or @($item.Target)[0] -ne $root) {
        throw "Unexpected existing path at $link"
    }
    return $link
}

function Get-Checksum([string]$file) {
    $stream = [IO.File]::OpenRead((Join-Path $root $file))
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
    } finally {
        $stream.Dispose()
        $hash.Dispose()
    }
}

function Get-Archive([string]$file, [string]$url, [string]$sha256) {
    if (!(Test-Path -LiteralPath $file) -or (Get-Checksum $file) -ne $sha256) {
        Write-Host "Downloading $file ..."
        & curl.exe -fSL --retry 2 --connect-timeout 20 --max-time 1200 -o $file $url
        if ($LASTEXITCODE -or (Get-Checksum $file) -ne $sha256) {
            throw "Download or checksum verification failed: $file"
        }
    }
}

function Install-Database {
    if (Test-Path '.tools\pgsql\.zhuying-17.4-3.7.0') { return }
    if (Test-Path "$data\postmaster.pid") { throw 'Stop the project database before installing.' }
    New-Item -ItemType Directory -Path .tools -Force | Out-Null
    Get-Archive '.tools\postgresql-17.4.zip' 'https://get.enterprisedb.com/postgresql/postgresql-17.4-1-windows-x64-binaries.zip' '80BB49E80DF0100DD52E7B3C647896F8D8CFDE760B6473E5180819C8DF4B23C4'
    Get-Archive '.tools\postgis-3.7.0.zip' 'https://download.osgeo.org/postgis/windows/pg17/postgis-bundle-pg17-3.7.0x64.zip' '719F633CB69FC847EDB8CAED5BF2E90E6C2C5F41DAD198272AB9E1F4AADAEB76'
    & tar.exe -xf .tools/postgresql-17.4.zip -C .tools pgsql/bin pgsql/lib pgsql/share
    if ($LASTEXITCODE) { throw 'Cannot extract PostgreSQL.' }
    $bundle = 'postgis-bundle-pg17-3.7.0x64'
    & tar.exe -xf .tools/postgis-3.7.0.zip --strip-components 1 -C .tools/pgsql "$bundle/bin" "$bundle/lib" "$bundle/share" "$bundle/gdal-data"
    if ($LASTEXITCODE) { throw 'Cannot extract PostGIS.' }
    # The main libcurl imports libnghttp2-14.dll, absent in this particular OSGeo zip.
    Copy-Item -LiteralPath "$bin\postgisgui\libcurl.dll" -Destination "$bin\libcurl.dll" -Force
    New-Item -ItemType File -Path '.tools\pgsql\.zhuying-17.4-3.7.0' | Out-Null
}

function Set-Connection {
    $line = @()
    if (Test-Path $envFile) {
        $line = @(Get-Content -Encoding UTF8 $envFile | Where-Object { $_ -match '^\s*(export\s+)?DATABASE_URL\s*=' })
    }
    if (!$line.Count) {
        if (Test-Path "$data\PG_VERSION") { throw 'Existing cluster. Restore DATABASE_URL in backend/.env.' }
        $occupied = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port
        $port = 5432,5433 | Where-Object { $_ -notin $occupied } | Select-Object -First 1
        if (!$port) { throw 'Both ports 5432 and 5433 are busy.' }
        $bytes = New-Object byte[] 24
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($bytes)
        $rng.Dispose()
        $password = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
        $line = @("DATABASE_URL=postgresql://postgres:$password@127.0.0.1:$port/zhuying")
        [IO.File]::AppendAllText((Join-Path $root $envFile), [Environment]::NewLine + $line[0] + [Environment]::NewLine)
    }
    if ($line.Count -ne 1 -or $line[0] -notmatch '^DATABASE_URL=postgresql://postgres:([a-zA-Z0-9_-]{16,128})@127\.0\.0\.1:(5432|5433)/zhuying$') {
        throw 'backend/.env contains a different DATABASE_URL. Refusing to change it.'
    }
    $env:PGPASSWORD = $Matches[1]
    $env:PGPORT = $Matches[2]
    $env:PGHOST = '127.0.0.1'
    $env:PGUSER = 'postgres'
    $env:PGCONNECT_TIMEOUT = '5'
    Remove-Item Env:PGHOSTADDR,Env:PGSERVICE -ErrorAction SilentlyContinue
}

if ($Action -eq 'stop' -and !(Test-Path "$data\postmaster.pid")) {
    Write-Host 'Project database already stopped.'
    exit 0
}
$base = Get-PortableRoot
Set-Location -LiteralPath $base
$env:PATH = "$base\$bin;$env:PATH"
if ($Action -eq 'stop') {
    & "$bin\pg_ctl.exe" -D $data -m fast -w stop
    if ($LASTEXITCODE) { throw 'Could not stop the project database.' }
    Set-Location -LiteralPath $root
    if ($base -ne $root) { [IO.Directory]::Delete($base, $false) }
    exit 0
}

Install-Database
Set-Connection
if (!(Test-Path "$data\PG_VERSION")) {
    $pwFile = Join-Path '.tools' ([IO.Path]::GetRandomFileName())
    try {
        Set-Content -Encoding ASCII -LiteralPath $pwFile -Value $env:PGPASSWORD
        & "$bin\initdb.exe" -D $data -U postgres -E UTF8 --locale=C --auth=scram-sha-256 "--pwfile=$pwFile"
        if ($LASTEXITCODE) { throw 'initdb failed.' }
    } finally {
        Remove-Item -LiteralPath $pwFile -ErrorAction SilentlyContinue
    }
}
& "$bin\pg_ctl.exe" -D $data status | Out-Null
if ($LASTEXITCODE -eq 3) {
    # Keep the open log outside the data tree synced by PostgreSQL during recovery.
    & "$bin\pg_ctl.exe" -D $data -l "$base\.tools\pg.log" -o "-p $env:PGPORT -h 127.0.0.1" -w start
    if ($LASTEXITCODE) { throw 'Start failed. Check .tools/pg.log and the configured port.' }
} elseif ($LASTEXITCODE) { throw 'Cannot check project database status.' }

$state = Get-Content -LiteralPath "$data\postmaster.pid" -TotalCount 6
if ($state[3] -ne $env:PGPORT -or $state[5] -ne $env:PGHOST) {
    throw 'Existing server does not match backend/.env.'
}
$exists = & "$bin\psql.exe" -XwAt -d postgres -c "SELECT 1 FROM pg_database WHERE datname = 'zhuying'"
if ($LASTEXITCODE) { throw 'Cannot connect to PostgreSQL. Check backend/.env.' }
if ($exists -ne '1') {
    & "$bin\createdb.exe" -w zhuying
    if ($LASTEXITCODE) { throw 'Cannot create zhuying.' }
}
& "$bin\psql.exe" -Xw -d zhuying -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS postgis;' -c 'SELECT version(), postgis_lib_version();'
if ($LASTEXITCODE) { throw 'Cannot initialize PostGIS.' }
Write-Host "Database ready: 127.0.0.1:$env:PGPORT/zhuying"
