param(
    [string]$BaseUrl = $env:MC_AGENT_URL,
    [string]$Username,
    [switch]$ExercisePosture
)

$ErrorActionPreference = 'Stop'
if (-not $BaseUrl) { throw 'Set MC_AGENT_URL or pass -BaseUrl.' }
$BaseUrl = $BaseUrl.TrimEnd('/')

function Invoke-AgentApi {
    param(
        [string]$Path,
        [string]$Method = 'GET',
        [object]$Body,
        [string]$Token
    )

    $options = @{
        Uri = "$BaseUrl/$Path"
        Method = $Method
        TimeoutSec = 15
        NoProxy = $true
        SkipHttpErrorCheck = $true
    }
    if ($Token) { $options.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $Body) {
        $options.ContentType = 'application/json'
        $options.Body = $Body | ConvertTo-Json -Compress -Depth 8
    }
    Invoke-RestMethod @options
}

function Assert-ApiOk {
    param([object]$Response, [string]$Operation)
    if (-not $Response.ok) {
        $code = if ($Response.error.code) { $Response.error.code } else { 'unknown_error' }
        throw "$Operation failed: $code"
    }
}

if (-not $Username) { $Username = Read-Host '皮肤站用户名' }
if (-not $Username) { throw 'Username is required' }

if ($env:MC_AGENT_PASSWORD) {
    $password = $env:MC_AGENT_PASSWORD
} else {
    $securePassword = Read-Host '皮肤站密码（输入不显示）' -AsSecureString
    $password = [System.Net.NetworkCredential]::new('', $securePassword).Password
}
if (-not $password) { throw 'Password is required' }

try {
    $login = Invoke-AgentApi -Path 'auth/login' -Method POST -Body @{ username = $Username; password = $password }
} finally {
    $password = $null
    $securePassword = $null
}
Assert-ApiOk -Response $login -Operation 'login'
$token = $login.token
Write-Output "login=ok bot=$($login.bot_username)"

$postureChanged = $false
try {
    $ready = $false
    $lastCode = 'not_ready'
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Seconds 1
        $status = Invoke-AgentApi -Path 'status' -Token $token
        if ($status.ok -and $status.result.ready) { $ready = $true; break }
        if ($status.error.code) { $lastCode = $status.error.code }
        if ($i -eq 29) {
            $connect = Invoke-AgentApi -Path 'connect' -Method POST -Body @{} -Token $token
            Write-Output "connect_retry=$($connect.ok)"
        }
    }
    if (-not $ready) { throw "Bot did not become ready in 60 seconds; last API code: $lastCode" }
    Write-Output "ready=true pos=$($status.result.pos -join ',') health=$($status.result.health)"

    $inventory = Invoke-AgentApi -Path 'inventory' -Token $token
    Assert-ApiOk -Response $inventory -Operation 'inventory'
    Write-Output "inventory_items=$($inventory.result.items.Count)"

    $advancements = Invoke-AgentApi -Path 'advancements' -Method POST -Body @{ status = 'completed'; include_recipes = $false } -Token $token
    if ($advancements.ok) {
        Write-Output "completed_advancements=$($advancements.result.advancements.Count)"
    } else {
        Write-Output "advancements_pending=$($advancements.error.code)"
    }

    if ($ExercisePosture) {
        $posture = Invoke-AgentApi -Path 'posture' -Method POST -Body @{ sneak = $true } -Token $token
        Assert-ApiOk -Response $posture -Operation 'posture'
        $postureChanged = $true
        $during = Invoke-AgentApi -Path 'status' -Token $token
        Assert-ApiOk -Response $during -Operation 'status after posture'
        if (-not $during.result.sneaking) { throw 'Bot did not enter sneak posture' }
        Write-Output 'sneaking_during=True'
    }
} finally {
    if ($postureChanged) {
        try {
            $restore = Invoke-AgentApi -Path 'posture' -Method POST -Body @{ sneak = $false } -Token $token
            Assert-ApiOk -Response $restore -Operation 'restore posture'
            Write-Output 'sneaking_restored=True'
        } catch {
            Write-Warning "Could not restore posture: $($_.Exception.Message)"
        }
    }
    try {
        $logout = Invoke-AgentApi -Path 'auth/logout' -Method POST -Body @{} -Token $token
        Assert-ApiOk -Response $logout -Operation 'logout'
        Write-Output 'logout=ok'
    } catch {
        Write-Warning "Could not log out: $($_.Exception.Message)"
    }
    $token = $null
}
