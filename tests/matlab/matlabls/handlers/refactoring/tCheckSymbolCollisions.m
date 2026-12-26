% Copyright 2026 The MathWorks, Inc.
classdef tCheckSymbolCollisions < matlab.unittest.TestCase
    properties (Access = private)
        TempDir (1, 1) string = ""
        SimFolderDir (1, 1) string = ""
    end

    methods (TestClassSetup)
        function setupPaths (testCase)
            matlabDir = fullfile(fileparts(mfilename("fullpath")), "..", "..", "..", "..", "..", "matlab");
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            tempDir = string(tempname);
            mkdir(tempDir);
            testCase.TempDir = tempDir;

            simDir = fullfile(tempDir, "SimulinkHelpers");
            mkdir(simDir);
            testCase.SimFolderDir = simDir;
            writeText("function y = simFolderProbeFn(x), y = x; end", fullfile(simDir, "simFolderProbeFn.m"));

            % Create a temp context folder with a local function NOT on MATLAB path
            writeText("function y = ctxOnlyLocalFn(x), y = x + 1; end", fullfile(tempDir, "ctxOnlyLocalFn.m"));

            addpath(char(simDir));
            rehash;
            testCase.addTeardown(@() testCase.cleanupTempDir());
        end
    end

    methods (Access = private)
        function cleanupTempDir (testCase)
            if strlength(testCase.SimFolderDir) > 0 && isfolder(testCase.SimFolderDir)
                rmpath(char(testCase.SimFolderDir));
            end
            if strlength(testCase.TempDir) > 0 && isfolder(testCase.TempDir)
                rmdir(char(testCase.TempDir), "s");
            end
        end
    end

    methods (Test)
        function testGetRenameEnvironmentInfo (testCase)
            res = matlabls.handlers.refactoring.getRenameEnvironmentInfo();
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyGreaterThanOrEqual(res.namelengthmax, 63);
            testCase.verifyTrue(islogical(res.isR2019bOrLater));
            testCase.verifyTrue(islogical(res.isR2026aOrLater));
            testCase.verifyTrue(any(strcmp(res.keywords, 'if')));
            testCase.verifyTrue(any(strcmp(res.keywords, 'end')));
            testCase.verifyNotEmpty(res.matlabRelease);
        end

        function testCheckSymbolCollisionsBuiltinSimFolderContextDirAndPwdRestore (testCase)
            origPwd = pwd();
            res = matlabls.handlers.refactoring.checkSymbolCollisions( ...
                {'sin', 'simFolderProbeFn', 'ctxOnlyLocalFn', 'mls_nonexistent_sym_987654'}, ...
                {'', '', char(testCase.TempDir), ''} ...
            );
            testCase.verifyEqual(pwd(), origPwd);
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyEqual(numel(res.probes), 4);

            % 1. Built-in function `sin`
            pSin = res.probes{1};
            testCase.verifyTrue(pSin.isBuiltin);
            testCase.verifyFalse(pSin.hasLoadedSimulinkModel);
            testCase.verifyNotEmpty(pSin.entries);

            % 2. `.m` file inside folder named `SimulinkHelpers` must NOT report loaded Simulink model
            pSimDir = res.probes{2};
            testCase.verifyFalse(pSimDir.isBuiltin);
            testCase.verifyFalse(pSimDir.hasLoadedSimulinkModel);
            testCase.verifyNotEmpty(pSimDir.entries);
            testCase.verifyTrue(any(contains(pSimDir.entries, 'simFolderProbeFn.m')));

            % 3. Context-dir-only function discovered via temporary `cd(contextDir)`
            pCtx = res.probes{3};
            testCase.verifyFalse(pCtx.isBuiltin);
            testCase.verifyFalse(pCtx.hasLoadedSimulinkModel);
            testCase.verifyTrue(any(contains(pCtx.entries, 'ctxOnlyLocalFn.m')));

            % 4. Nonexistent symbol
            pNone = res.probes{4};
            testCase.verifyFalse(pNone.isBuiltin);
            testCase.verifyFalse(pNone.hasLoadedSimulinkModel);
            testCase.verifyEqual(pNone.existCode, 0);
        end

        function testLoadedSimulinkAnnotationFallbackRegexpMatchesWordBoundaries (testCase)
            % Execute checkSymbolCollisions against a temporary context folder containing
            % a synthetic `which` helper? No, `which` is a built-in resolved before cwd in
            % package scope; directly verify the exact regex embedded in checkSymbolCollisions.m!
            helperPath = fullfile( ...
                fileparts(mfilename("fullpath")), "..", "..", "..", "..", "..", ...
                "matlab", "+matlabls", "+handlers", "+refactoring", "checkSymbolCollisions.m" ...
            );
            srcText = fileread(helperPath);
            tok = regexp(srcText, "regexp\(entryStr,\s*'([^']+)'", 'tokens', 'once');
            testCase.verifyNotEmpty(tok, "Expected loaded-Simulink fallback regexp in checkSymbolCollisions.m");
            pat = tok{1};

            % Must match documented loaded Simulink model annotation
            testCase.verifyNotEmpty(regexp('myModel % Simulink model (loaded)', pat, 'once', 'ignorecase'));
            testCase.verifyNotEmpty(regexp('C:\models\myModel.slx % Simulink model (loaded)', pat, 'once', 'ignorecase'));
            % Must NOT match arbitrary folder names or Simulink class methods or non-loaded mentions
            testCase.verifyEmpty(regexp('C:\SimulinkHelpers\loadedFn.m', pat, 'once', 'ignorecase'));
            testCase.verifyEmpty(regexp('C:\work\foo.m % Simulink.BlockDiagram method', pat, 'once', 'ignorecase'));
            testCase.verifyEmpty(regexp('C:\work\foo.m % Preloaded Simulinkish note', pat, 'once', 'ignorecase'));
        end
    end
end

function writeText (text, filePath)
    fid = fopen(filePath, 'w', 'n', 'UTF-8');
    assert(fid ~= -1, 'Unable to open file for writing: %s', filePath);
    cleanupObj = onCleanup(@() fclose(fid));
    fprintf(fid, '%s\n', text);
end
