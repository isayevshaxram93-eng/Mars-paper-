@echo off
rem Mars Paper: run npm with the portable Node.js from .tools
rem Examples:  mp run setup    mp run dev    mp run backup    mp test
setlocal
set "PATH=%~dp0.tools\node;%PATH%"
cd /d "%~dp0"
npm %*
