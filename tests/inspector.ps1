param([string]$BaseUrl = 'http://127.0.0.1:4000', [switch]$CheckExpiry)
$ErrorActionPreference = 'Stop'

function Assert-True($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}
function New-EvalToken($Profile) {
    (Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/eval/token" -ContentType 'application/json' -Body ($Profile | ConvertTo-Json)).token
}
# Bootstrap Inspector with its supported Node runtime, including npm's engine check.
$node = & npx.cmd --yes --package=node@22 -- node -p process.execPath
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the Inspector Node runtime' }
$npx = Join-Path (Split-Path (Get-Command npx.cmd).Source) 'node_modules/npm/bin/npx-cli.js'
$globalNpx = Join-Path (npm.cmd prefix -g) 'node_modules/npm/bin/npx-cli.js'
if (Test-Path $globalNpx) { $npx = $globalNpx }
$bins = @(& $node $npx --yes --package=@modelcontextprotocol/inspector@2.20.0 -- where.exe mcp-inspector.cmd)
if ($LASTEXITCODE -ne 0 -or !$bins.Count) { throw 'Could not resolve MCP Inspector' }
$modules = Split-Path (Split-Path $bins[0])
$package = Join-Path $modules '@modelcontextprotocol/inspector'
$manifest = Get-Content -Raw (Join-Path $package 'package.json') | ConvertFrom-Json
$launcher = Join-Path $package $manifest.bin.'mcp-inspector'

function Invoke-Inspector($Token, [string[]]$Arguments, [switch]$ExpectToolError) {
    $errFile = [IO.Path]::GetTempFileName()
    try {
        # Windows PowerShell 5.1 turns redirected native stderr into error records.
        # Let Inspector finish, then validate its exit status and JSON response.
        $previousPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $raw = & $node $launcher --cli "$BaseUrl/mcp" --transport http --format json --header "Authorization: Bearer $Token" @Arguments 2> $errFile
            $code = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousPreference
        }
        $expected = if ($ExpectToolError) { 5 } else { 0 }
        if ($code -ne $expected) {
            $diagnostic = ([IO.File]::ReadAllText($errFile)).Replace($Token, '[redacted]')
            throw "Inspector exited with $code (expected $expected). $diagnostic"
        }
        (($raw -join [Environment]::NewLine) | ConvertFrom-Json).result
    } finally {
        [IO.File]::Delete($errFile)
    }
}
function Check-Status($Url, $Headers, $Body, $Expected) {
    try {
        Invoke-RestMethod -Uri $Url -Method Post -Headers $Headers -ContentType 'application/json' -Body $Body | Out-Null
    } catch {
        if ([int]$_.Exception.Response.StatusCode -eq $Expected) { return }
        throw
    }
    throw "Expected HTTP $Expected"
}

Check-Status "$BaseUrl/mcp" @{} '{}' 401
Check-Status "$BaseUrl/mcp" @{Authorization = 'Bearer invalid'} '{}' 401
Check-Status "$BaseUrl/api/eval/token" @{} '{"diet":"unknown"}' 400
$veg = @{diet='veg'; allergens=@('Peanuts'); city='Bengaluru'; budget=300}
$token = New-EvalToken $veg
Assert-True ($token -and $token -ne (New-EvalToken $veg)) 'Expected fresh eval tokens'
$discovery = Invoke-Inspector $token @('--method','tools/list')
foreach ($name in 'get_menu','search_restaurants','add_to_cart','view_cart','preview_order','place_order','track_order','cancel_order') {
    $tool = $discovery.tools | Where-Object name -eq $name
    Assert-True ($tool.inputSchema -and $tool.outputSchema) "Missing schemas for $name"
}

$search = Invoke-Inspector $token @('--method','tools/call','--tool-name','search_restaurants','--tool-arg','query=Chaat Hub 1','--tool-arg','cuisine=South Indian')
$restaurant = $search.structuredContent.restaurants | Where-Object restaurant_id -eq 'R001'
Assert-True ($restaurant.city -eq 'Bengaluru') 'Expected R001 in Bengaluru'
$menu = Invoke-Inspector $token @('--method','tools/call','--tool-name','get_menu','--tool-arg','restaurant_id=R001')
$dishes = $menu.structuredContent.dishes
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../1797832421911-twiggy_genie_v1/twiggy_genie_v1/dishes.json') -Raw -Encoding utf8 | ConvertFrom-Json
$expected = @($source | Where-Object { $_.restaurant_id -eq 'R001' -and $_.veg_type -eq 'veg' -and $_.price -le 300 -and $_.allergens -notcontains 'peanut' })
Assert-True ($expected.Count -gt 0 -and $dishes.Count -eq $expected.Count) 'Incorrect menu size'
Assert-True (-not (Compare-Object ($expected.id | Sort-Object) ($dishes.dish_id | Sort-Object))) 'Dish IDs differ from seed'
foreach ($dish in $dishes) {
    $row = $expected | Where-Object id -eq $dish.dish_id
    Assert-True ($dish.price -eq $row.price -and $dish.eta_minutes -ge $row.prep_minutes) 'Price or ETA mismatch'
}
Assert-True ($restaurant.matching_dish_count -eq $dishes.Count) 'Search disagrees with menu'
Assert-True ($restaurant.top_dishes.Count -eq 3 -and ($restaurant.top_dishes.dish_id -join ',') -eq ($dishes[0..2].dish_id -join ',')) 'Top dishes disagree with menu'
$filtered = Invoke-Inspector $token @('--method','tools/call','--tool-name','get_menu','--tool-arg','restaurant_id=R001','--tool-arg','query=Idli','--tool-arg','limit=1')
Assert-True ($filtered.structuredContent.dishes.Count -eq 1 -and $filtered.structuredContent.dishes[0].name -match 'Idli' -and $filtered.structuredContent.matching_dish_count -gt 1) 'Filtered menu failed'
Write-Output "Inspector verified R001 and all $($dishes.Count) eligible dish IDs."

$empty = Invoke-Inspector $token @('--method','tools/call','--tool-name','search_restaurants','--tool-arg','max_eta_minutes=0')
Assert-True ($null -ne $empty.total -or $null -ne $empty.structuredContent) 'Missing search result'
Assert-True ($empty.structuredContent.total -eq 0) 'Zero-minute ETA should have no matches'
$mumbai = New-EvalToken @{diet='jain'; allergens=@('dairy'); city='Mumbai'; budget=500}
$search = Invoke-Inspector $mumbai @('--method','tools/call','--tool-name','search_restaurants')
$matches = @($search.structuredContent.restaurants)
Assert-True ($matches.Count -gt 0 -and $matches[0].restaurant_id) 'Expected Mumbai matches'
foreach ($r in $matches) {
    Assert-True ($r.city -eq 'Mumbai' -and $r.top_dish.jain_friendly -and $r.top_dish.veg_type -eq 'veg' -and $r.top_dish.allergens -notcontains 'dairy' -and $r.top_dish.price -le 500) 'Profile filtering failed'
}
$blocked = Invoke-Inspector $mumbai -ExpectToolError @('--method','tools/call','--tool-name','get_menu','--tool-arg','restaurant_id=R001')
Assert-True $blocked.isError 'Cross-city menu must be unavailable'
Write-Output "Inspector verified $($matches.Count) Mumbai results and rejected the Bengaluru menu for this profile."
Assert-True ($blocked.content[0].text -eq "Restaurant unavailable in your city.") "Unexpected rejection reason"
function Read-Cart($Token) {
    (Invoke-Inspector $Token @('--method','tools/call','--tool-name','view_cart')).structuredContent
}
function Add-Dish($Token, $Id, $Quantity, [switch]$Reject) {
    Invoke-Inspector $Token @('--method','tools/call','--tool-name','add_to_cart','--tool-arg',"dish_id=$Id",'--tool-arg',"quantity=$Quantity") -ExpectToolError:$Reject
}
$shopper = @{diet='veg'; allergens=@('Peanuts'); city='Bengaluru'; budget=572}
$first = New-EvalToken $shopper
$second = New-EvalToken $shopper
$original = Read-Cart $first
Assert-True ($original.version -eq 0 -and $original.items.Count -eq 0 -and $original.total -eq 0) 'Expected empty cart'
$added = (Add-Dish $first D0005 1).structuredContent
Assert-True ($added.cart_id -and $added.version -eq 1 -and $added.total -eq 286) 'First add failed'
$again = (Add-Dish $first D0005 1).structuredContent
Assert-True ($again.cart_id -eq $added.cart_id -and $again.items.Count -eq 1 -and $again.items[0].quantity -eq 2 -and $again.total -eq 572) 'Repeated add or exact budget failed'

foreach ($case in @(
    @{ id='D0002'; reason='Dish conflicts with your diet.' },
    @{ id='D0010'; reason='Dish contains an excluded allergen.' },
    @{ id='D0009'; reason='Cart total exceeds your budget.' }
)) {
    $rejection = Add-Dish $first $case.id 1 -Reject
    Assert-True ($rejection.isError -and $rejection.content[0].text -eq $case.reason) "Wrong rejection for $($case.id)"
}
$after = Read-Cart $first
Assert-True (($after | ConvertTo-Json -Depth 5) -eq ($again | ConvertTo-Json -Depth 5)) 'Rejected add changed the cart'
Assert-True ((Read-Cart $second).items.Count -eq 0) 'Second user inherited another cart'
$other = (Add-Dish $second D0009 2).structuredContent
Assert-True ($other.cart_id -ne $added.cart_id -and $other.total -eq 456 -and $other.items[0].quantity -eq 2) 'Second cart incorrect'
Assert-True ((Read-Cart $first).total -eq 572) 'Second user modified the first cart'
Write-Output 'Inspector verified isolated carts, quantities, exact-budget acceptance and unchanged carts after diet, allergen and budget rejections.'
function Preview($Token, [switch]$Reject) {
    Invoke-Inspector $Token @('--method','tools/call','--tool-name','preview_order') -ExpectToolError:$Reject
}
function Place($Token, $Id, [switch]$Reject, [switch]$HighValueAck) {
    $flags = @('--method','tools/call','--tool-name','place_order','--tool-arg',"confirmation_id=$Id")
    if ($HighValueAck) { $flags += @('--tool-arg','high_value_acknowledged=true') }
    Invoke-Inspector $Token $flags -ExpectToolError:$Reject
}

# The second shopper's cart is kept unchanged for the wall-clock expiry test.
$timed = (Preview $second).structuredContent
$quote = (Preview $first).structuredContent
Assert-True ($quote.confirmation_id -and $quote.cart_id -eq $after.cart_id -and $quote.version -eq $after.version -and $quote.total -eq 572 -and $quote.items[0].quantity -eq 2 -and $quote.eta_minutes -gt 0) 'Wrong preview'
Assert-True ((Place $second $quote.confirmation_id -Reject).content[0].text -eq 'Invalid confirmation ID.') 'Cross-user confirmation accepted'
Assert-True ((Place $first ([guid]::NewGuid().ToString()) -Reject).content[0].text -eq 'Invalid confirmation ID.') 'Unknown confirmation accepted'
$placed = (Place $first $quote.confirmation_id).structuredContent
Assert-True ($placed.order_id -and $placed.status -eq 'PLACED' -and $placed.total -eq $quote.total) 'Placement failed'
$retry = (Place $first $quote.confirmation_id).structuredContent
Assert-True ($retry.order_id -eq $placed.order_id) 'Retry created a duplicate'
Assert-True ((Read-Cart $first).items.Count -eq 0) 'Placed cart still active'
Assert-True ((Preview $first -Reject).content[0].text -eq 'Your cart is empty.') 'Empty cart preview succeeded'

$office = New-EvalToken @{diet='veg'; allergens=@(); city='Bengaluru'; budget=3000}
Add-Dish $office D0005 1 | Out-Null
$old = (Preview $office).structuredContent
Add-Dish $office D0005 7 | Out-Null
Assert-True ((Place $office $old.confirmation_id -Reject).content[0].text -eq 'Your cart or quote changed. Preview again.') 'Stale confirmation accepted'
$large = (Preview $office).structuredContent
Assert-True ($large.total -eq 2288 -and $large.requires_high_value_ack) 'High value flag missing'
Assert-True ((Place $office $large.confirmation_id -Reject).content[0].text -match 'separately approve') 'Missing high-value acknowledgement accepted'
$officeOrder = (Place $office $large.confirmation_id -HighValueAck).structuredContent
Assert-True ($officeOrder.total -eq 2288) 'Acknowledged order failed'
Write-Output 'Inspector verified preview, placement, retry, ownership, cart version and high-value acknowledgement.'

function Order-Tool($Token, $Name, $Id, [switch]$Reject) {
    Invoke-Inspector $Token @('--method','tools/call','--tool-name',$Name,'--tool-arg',"order_id=$Id") -ExpectToolError:$Reject
}
foreach ($name in 'track_order','cancel_order') {
    $denied = Order-Tool $second $name $officeOrder.order_id -Reject
    Assert-True ($denied.content[0].text -eq 'Order not found.') "Foreign order exposed by $name"
}
$cancelled = (Order-Tool $office cancel_order $officeOrder.order_id).structuredContent
Assert-True ($cancelled.status -eq 'CANCELLED' -and $cancelled.events[-1].status -eq 'CANCELLED') 'Early cancellation failed'
$againCancelled = (Order-Tool $office cancel_order $officeOrder.order_id).structuredContent
Assert-True ($againCancelled.events.Count -eq $cancelled.events.Count) 'Cancellation retry added an event'

Write-Output 'Tracking the first order through delivery (about 40 seconds from placement).'
$deadline = [DateTime]::UtcNow.AddSeconds(75)
do {
    $tracked = (Order-Tool $first track_order $placed.order_id).structuredContent
    Assert-True ($tracked.events[-1].status -eq $tracked.status) 'Timeline differs from current status'
    Write-Output "Order status: $($tracked.status)"
    if ($tracked.status -eq 'DELIVERED') { break }
    Start-Sleep -Seconds 3
} while ([DateTime]::UtcNow -lt $deadline)
Assert-True (($tracked.events.status -join ',') -eq 'PLACED,ACCEPTED,PREPARING,OUT_FOR_DELIVERY,DELIVERED') 'Incomplete or duplicate order timeline'
$late = Order-Tool $first cancel_order $placed.order_id -Reject
Assert-True ($late.content[0].text -eq 'Cancellation closes when preparation begins.') 'Late cancellation accepted'
$terminal = (Order-Tool $office track_order $officeOrder.order_id).structuredContent
Assert-True ($terminal.status -eq 'CANCELLED' -and $terminal.events.Count -eq $cancelled.events.Count) 'Cancelled order advanced'
Write-Output 'Inspector verified delivery, cancellation, terminal states and per-user access.'

if ($CheckExpiry) {
    $expiry = [DateTimeOffset]::Parse($timed.expires_at)
    $seconds = [Math]::Max(0, [Math]::Ceiling(($expiry - [DateTimeOffset]::UtcNow).TotalSeconds))
    Write-Output "Waiting $seconds seconds for the real confirmation to expire."
    Start-Sleep -Seconds $seconds
    Assert-True ((Place $second $timed.confirmation_id -Reject).content[0].text -eq 'Confirmation expired. Preview again.') 'Expired confirmation accepted'
    Assert-True ((Read-Cart $second).total -eq $timed.total) 'Expired checkout altered the cart'
    Write-Output 'Inspector verified expiry and preservation of the active cart.'
}
Write-Output 'PASS: all requested Inspector checks passed.'
