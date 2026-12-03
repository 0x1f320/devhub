param([string]$OutputDirectory = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$wpf = Join-Path $framework 'WPF'
& "$framework\csc.exe" /nologo /target:winexe "/out:$OutputDirectory\Review.exe" `
  "/reference:$framework\System.Xaml.dll" "/reference:$wpf\WindowsBase.dll" `
  "/reference:$wpf\PresentationCore.dll" "/reference:$wpf\PresentationFramework.dll" "$PSScriptRoot\Review.cs"
exit $LASTEXITCODE
