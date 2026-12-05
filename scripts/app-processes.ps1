# Lists the Clip Tool app's whole process tree with memory and CPU, to measure what it really costs.
#
#   powershell -ExecutionPolicy Bypass -File scripts\app-processes.ps1 [-RootPid N] [-SampleSeconds 10] [-Json]
#
# Without -RootPid it finds the app started from this repository. CPU is the share of ONE core over
# the sample. "Private WS" is what Task Manager's Memory column shows.
param(
    [int]$RootPid = 0,
    [int]$SampleSeconds = 10,
    [switch]$Json
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot

function Get-Tree([int[]]$roots, $all) {
    $found = @{}
    $queue = New-Object System.Collections.Queue
    foreach ($r in $roots) { $queue.Enqueue($r) }
    while ($queue.Count) {
        $id = [int]$queue.Dequeue()
        # This script and its own console host are not part of the app.
        if ($found.ContainsKey($id) -or $id -eq $PID) { continue }
        $p = $all | Where-Object { $_.ProcessId -eq $id }
        if (-not $p) { continue }
        $found[$id] = $p
        foreach ($c in ($all | Where-Object { $_.ParentProcessId -eq $id -and $_.CreationDate -ge $p.CreationDate })) {
            $queue.Enqueue([int]$c.ProcessId)
        }
    }
    return $found
}

$all = Get-CimInstance Win32_Process
if ($RootPid) { $roots = @($RootPid) }
else {
    $prefix = Join-Path $repo 'node_modules\electron\'
    $roots = @($all | Where-Object {
        $_.Name -eq 'electron.exe' -and $_.ExecutablePath -and
        $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and
        $_.CommandLine -notlike '*--type=*'
    } | ForEach-Object { [int]$_.ProcessId })
}
if (-not $roots) { Write-Error 'Clip Tool is not running'; exit 1 }

$before = Get-Tree $roots $all
$start = Get-Date
Start-Sleep -Seconds $SampleSeconds
$later = Get-CimInstance Win32_Process
$after = Get-Tree $roots $later
$elapsed = ((Get-Date) - $start).TotalSeconds
# The private working set comes from the kernel's process list (what Task Manager reads). The
# performance-counter classes that also offer it are missing on some PCs.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ProcessList {
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int needed);
    public static Dictionary<int, long> PrivateWorkingSets() {
        int size = 1 << 20, needed;
        while (true) {
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                int status = NtQuerySystemInformation(5, buffer, size, out needed);
                if (status == unchecked((int)0xC0000004)) { size = needed + 65536; continue; }
                if (status != 0) throw new InvalidOperationException("NtQuerySystemInformation " + status);
                Dictionary<int, long> result = new Dictionary<int, long>();
                long offset = 0;
                while (true) {
                    IntPtr entry = new IntPtr(buffer.ToInt64() + offset);
                    // 64-bit SYSTEM_PROCESS_INFORMATION: private working set at 8, process id at 80.
                    result[(int)Marshal.ReadInt64(entry, 80)] = Marshal.ReadInt64(entry, 8);
                    int next = Marshal.ReadInt32(entry, 0);
                    if (next == 0) return result;
                    offset += next;
                }
            } finally { Marshal.FreeHGlobal(buffer); }
        }
    }
}
'@
$privateWs = [ProcessList]::PrivateWorkingSets()
$rows = @(foreach ($id in $after.Keys) {
    $p = $after[$id]
    $type = ''
    if ($p.CommandLine -match '--type=([\w-]+)') { $type = $Matches[1] }
    if ($p.CommandLine -match '--utility-sub-type=([\w.]+)') { $type = "$type $($Matches[1])" }
    $cpu = $null
    if ($before.ContainsKey($id)) {
        $ticks = ($p.KernelModeTime + $p.UserModeTime) - ($before[$id].KernelModeTime + $before[$id].UserModeTime)
        $cpu = [math]::Round($ticks / 1e7 / $elapsed * 100, 2)
    }
    [pscustomobject]@{
        pid = $id
        name = $p.Name
        type = $type
        workingSetMb = [math]::Round($p.WorkingSetSize / 1MB, 1)
        privateWsMb = [math]::Round($privateWs[$id] / 1MB, 1)
        commitMb = [math]::Round($p.PrivatePageCount / 1MB, 1)
        cpuPercentOfOneCore = $cpu
    }
}) | Sort-Object name, pid

if ($Json) { ConvertTo-Json -InputObject @($rows) -Compress }
else {
    $rows | Format-Table -AutoSize
    'total: {0} processes, {1:N1} MB private working set, {2:N1} MB working set (shared pages counted repeatedly)' -f `
        @($rows).Count, ($rows | Measure-Object privateWsMb -Sum).Sum, ($rows | Measure-Object workingSetMb -Sum).Sum
}
