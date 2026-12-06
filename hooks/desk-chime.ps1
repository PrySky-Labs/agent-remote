$ErrorActionPreference = 'SilentlyContinue'
$title = [string]$env:ART_CHIME_TITLE
$body  = [string]$env:ART_CHIME_BODY
if ([string]::IsNullOrWhiteSpace($title)) { $title = 'Agent Remote' }
if ([string]::IsNullOrWhiteSpace($body))  { $body  = 'Step completed.' }

if (-not [string]::IsNullOrWhiteSpace($env:ART_CHIME_TEST_MARKER)) {
  Start-Sleep -Milliseconds 450
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($env:ART_CHIME_TEST_MARKER, ($title + '|' + $body), $utf8)
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class ArDeskCard : Form {
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get {
    CreateParams cp = base.CreateParams;
    cp.ExStyle |= 0x08000000 | 0x00000008 | 0x00000080;
    return cp;
  } }
  public void ShowNoActivate() { ShowWindow(this.Handle, 4); }
}
"@

try {
  $wav = Join-Path $env:windir 'Media\Windows Notify System Generic.wav'
  if (Test-Path -LiteralPath $wav) {
    $sp = New-Object System.Media.SoundPlayer $wav
    $sp.Play()
  } else {
    [System.Media.SystemSounds]::Exclamation.Play()
  }
} catch {}

$f = New-Object ArDeskCard
$f.FormBorderStyle = 'None'
$f.ShowInTaskbar = $false
$f.StartPosition = 'Manual'
$f.BackColor = [System.Drawing.Color]::FromArgb(28, 35, 52)
$f.Opacity = 0.98

$w = 368
$h = 92
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Size = New-Object System.Drawing.Size($w, $h)
$f.Location = New-Object System.Drawing.Point(($wa.Right - $w - 16), ($wa.Bottom - $h - 16))

$goldAccent = [System.Drawing.Color]::FromArgb(214, 174, 98)
$goldText   = [System.Drawing.Color]::FromArgb(229, 198, 135)
$mainText   = [System.Drawing.Color]::FromArgb(241, 245, 249)
$mutedText  = [System.Drawing.Color]::FromArgb(148, 163, 184)

$bar = New-Object System.Windows.Forms.Panel
$bar.BackColor = $goldAccent
$bar.SetBounds(0, 0, 4, $h)

$lblBrand = New-Object System.Windows.Forms.Label
$lblBrand.Text = 'Agent Remote'
$lblBrand.ForeColor = $goldText
$lblBrand.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
$lblBrand.SetBounds(16, 10, ($w - 52), 18)

$lblClose = New-Object System.Windows.Forms.Label
$lblClose.Text = [string][char]0x00D7
$lblClose.ForeColor = $mutedText
$lblClose.TextAlign = 'MiddleCenter'
$lblClose.Font = New-Object System.Drawing.Font('Segoe UI', 11)
$lblClose.SetBounds(($w - 32), 6, 24, 22)

$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = $title
$lblTitle.ForeColor = $mainText
$lblTitle.AutoEllipsis = $true
$lblTitle.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
$lblTitle.SetBounds(16, 31, ($w - 28), 23)

$lblBody = New-Object System.Windows.Forms.Label
$lblBody.Text = $body
$lblBody.ForeColor = $mutedText
$lblBody.AutoEllipsis = $true
$lblBody.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$lblBody.SetBounds(16, 56, ($w - 28), 22)

$closeAction = { $f.Close() }
$f.Add_Click($closeAction)
$lblBrand.Add_Click($closeAction)
$lblClose.Add_Click($closeAction)
$lblTitle.Add_Click($closeAction)
$lblBody.Add_Click($closeAction)

$f.Add_Paint({
  param($sender, $e)
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(90, 214, 174, 98), 1)
  $e.Graphics.DrawRectangle($pen, 0, 0, ($w - 1), ($h - 1))
  $pen.Dispose()
})

$f.Controls.Add($bar)
$f.Controls.Add($lblBrand)
$f.Controls.Add($lblClose)
$f.Controls.Add($lblTitle)
$f.Controls.Add($lblBody)
$f.Add_Shown({ $f.ShowNoActivate() })

$t = New-Object System.Windows.Forms.Timer
$t.Interval = 6500
$t.Add_Tick({
  $t.Stop()
  $f.Close()
})
$t.Start()

[System.Windows.Forms.Application]::Run($f)
$t.Dispose()
$f.Dispose()
