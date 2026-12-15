# Arma la página completa de Tesorería a partir de src/Index.html y sus partes, igual que
# armarIndex_() en src/Código.gs: cada línea <!--incluir:Nombre--> se reemplaza por src/Nombre.html
# (a las partes Js* se les quita el <script> de la primera línea y el </script> de la última).
# Sirve para probar la página en la PC sin Apps Script.
#
#   .\herramientas\armar-index.ps1                      -> deja la página en Index.armado.html (carpeta temporal)
#   .\herramientas\armar-index.ps1 -Salida C:\algo.html
param([string]$Salida = (Join-Path $env:TEMP 'Index.armado.html'))

$src = Join-Path $PSScriptRoot '..\src'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Read-Parte([string]$nombre) {
  [System.IO.File]::ReadAllText((Join-Path $src "$nombre.html"), $utf8)
}

$armado = [regex]::Replace((Read-Parte 'Index'), '(?m)^<!--incluir:(\w+)-->$', {
  param($m)
  $nombre = $m.Groups[1].Value
  $c = Read-Parte $nombre
  if ($nombre -like 'Js*') {
    $c = $c -replace '^<script>\r?\n', ''
    return ($c -replace '\r?\n</script>\s*$', '')
  }
  return ($c -replace '\r?\n$', '')
})

[System.IO.File]::WriteAllText($Salida, $armado, $utf8)
Write-Output "Listo: $Salida"
