# Full-screen test pattern on the primary monitor: four color patches and a moving block
# redrawn once per display refresh. Closes itself after -Seconds, or on Esc.
param([ValidateRange(1, 120)][int]$Seconds = 20)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Native -Name Dwm -MemberDefinition '[DllImport("dwmapi.dll")] public static extern int DwmFlush();'

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.Bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::Black
$form.KeyPreview = $true
$script:open = $true
$form.Add_KeyDown({ if ($_.KeyCode -eq 'Escape') { $script:open = $false } })
$form.Add_FormClosed({ $script:open = $false })
$form.Show()

$w = $form.ClientSize.Width
$h = $form.ClientSize.Height
$buffer = New-Object System.Drawing.Bitmap $w, $h
$canvas = [System.Drawing.Graphics]::FromImage($buffer)
$screen = $form.CreateGraphics()
$colors = @(@(191, 0, 0), @(0, 191, 0), @(0, 0, 191), @(128, 128, 128))
$brushes = foreach ($c in $colors) { New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($c[0], $c[1], $c[2])) }
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$frame = 0
try {
    while ($script:open -and $clock.Elapsed.TotalSeconds -lt $Seconds) {
        $canvas.Clear([System.Drawing.Color]::Black)
        for ($i = 0; $i -lt 4; $i++) { $canvas.FillRectangle($brushes[$i], $i * $w / 4, 0, $w / 4, $h * 0.4) }
        $x = ($frame * 24) % ($w - 300)
        $canvas.FillRectangle([System.Drawing.Brushes]::White, $x, $h * 0.6, 300, 250)
        $screen.DrawImageUnscaled($buffer, 0, 0)
        [void][Native.Dwm]::DwmFlush()
        [System.Windows.Forms.Application]::DoEvents()
        $frame++
    }
}
finally {
    $rate = $frame / $clock.Elapsed.TotalSeconds
    $form.Close(); $canvas.Dispose(); $buffer.Dispose(); $screen.Dispose()
    Write-Output ("drew {0} frames, {1:N1}/s (color test only; too slow to judge capture frame rate)" -f $frame, $rate)
}
