param([Parameter(Mandatory)][string]$Review)
$ErrorActionPreference = 'Stop'
try {
    # Only accept the exact compact, ordered JSON emitted by seal-builds.
    $file = Get-Item -LiteralPath $Review
    if ($file.Name -cne 'review.json' -or $file.Length -gt 65536) { throw }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $raw = [IO.File]::ReadAllText($file.FullName, $utf8)
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'inspect-workers-builds.mjs'))
    $fields = [regex]::Match($source, '(?s)export const fields = \{(.*?)\};').Groups[1].Value
    $str = '"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"'
    $types = @{ string = $str; boolean = '(?:true|false)'; patterns = "\[(?:$str(?:,$str)*)?\]" }
    $parts = foreach ($entry in [regex]::Matches($fields, '(?m)^  ([a-z_]+): "([a-z]+)",\r?$')) {
        $type = $types[$entry.Groups[2].Value]
        if (!$type) { throw }
        '"' + $entry.Groups[1].Value + '":' + $type
    }
    if ($parts.Count -ne 8) { throw }
    $pattern = '\A\{"tag":"([a-f0-9]{32})","expected":(\{' + ($parts -join ',') + '\})\}\z'
    if ($raw -cnotmatch $pattern) { throw }
    $expected = $Matches[2]
    if ($expected.Contains($Matches[1])) { throw }
    $candidate = '{"repository":"ttokutake/basketball-news","expected":' + $expected + '}'
    $outPath = Join-Path $file.DirectoryName 'candidate.json'
    $stream = [IO.File]::Open($outPath, 'CreateNew', 'Write', 'None')
    try {
        $bytes = $utf8.GetBytes($candidate)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
} catch {
    throw 'STOP: check original review file and candidate destination.'
}
