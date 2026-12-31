@echo off
rem The command line entry of an installed Yuan: runs the bundled node, whatever this PC has.
rem Bundled tools go last in PATH so the owner's own win. Claude Code installs itself into .local\bin.
setlocal
set "PATH=%PATH%;%USERPROFILE%\.local\bin;%~dp0tools"
"%~dp0runtime\node.exe" "%~dp0apps\core\bin\yuan.mjs" %*
