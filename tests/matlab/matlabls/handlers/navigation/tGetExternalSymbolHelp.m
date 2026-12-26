% Copyright 2026 The MathWorks, Inc.
classdef tGetExternalSymbolHelp < matlab.unittest.TestCase
    properties (Access = private)
        TempDirA (1, 1) string = ""
        TempDirB (1, 1) string = ""
    end

    methods (TestClassSetup)
        function setupPaths (testCase)
            matlabDir = fullfile(fileparts(mfilename("fullpath")), "..", "..", "..", "..", "..", "matlab");
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            dirA = string(tempname);
            dirB = string(tempname);
            mkdir(dirA);
            mkdir(dirB);
            mkdir(fullfile(dirA, "+extpkg"));
            testCase.TempDirA = dirA;
            testCase.TempDirB = dirB;

            % 1. Package function with HTML markup, entities (&lt; &gt; &amp; &quot;), comparison `<`, and trailing footers
            pkgFnCode = strjoin([
                "function y = computeGain(x)"
                "%COMPUTEGAIN Compute &quot;gain&quot; &amp; scale for <strong>x &lt; 10</strong> using <a href=""matlab:help('sin')"">sin</a>."
                "%"
                "%   Requires 0 < x && x <= 10."
                "%"
                "%   Reference page in Doc Center"
                "%   See also cos, tan."
                "y = sin(x);"
                "end"
            ], newline);
            writeText(pkgFnCode, fullfile(dirA, "+extpkg", "computeGain.m"));

            % 1b. Plain external script, classdef with Property & Event, and @ExtAtClass folder
            writeText(strjoin([
                "%EXTSCRIPT External initialization script help."
                "xExtScript = 42;"
            ], newline), fullfile(dirA, "extScript.m"));

            writeText(strjoin([
                "classdef ExtSignalClass < handle"
                "%EXTSIGNALCLASS External class documentation."
                "    properties"
                "        % SampleRate property documentation."
                "        SampleRate (1, 1) double = 1000"
                "    end"
                "    events"
                "        % FrameReady event documentation."
                "        FrameReady"
                "    end"
                "    methods"
                "        function y = stepMethod(obj, x)"
                "        %STEPMETHOD Step method documentation."
                "            y = x * obj.SampleRate;"
                "        end"
                "    end"
                "end"
            ], newline), fullfile(dirA, "ExtSignalClass.m"));

            writeText(strjoin([
                "function y = UnrelatedSameDir(x)"
                "%UNRELATEDSAMEDIR Unrelated file in dirA."
                "y = x;"
                "end"
            ], newline), fullfile(dirA, "UnrelatedSameDir.m"));

            atDir = fullfile(dirA, "@ExtAtClass");
            mkdir(atDir);
            writeText(strjoin([
                "classdef ExtAtClass"
                "%EXTATCLASS At-folder class documentation."
                "    methods"
                "        y = atStep(obj, x)"
                "    end"
                "end"
            ], newline), fullfile(atDir, "ExtAtClass.m"));
            writeText(strjoin([
                "function y = atStep(obj, x)"
                "%ATSTEP Concrete @ExtAtClass/atStep.m documentation."
                "    y = x;"
                "end"
            ], newline), fullfile(atDir, "atStep.m"));
            writeText(strjoin([
                "function y = otherAtMethod(obj, x)"
                "%OTHERATMETHOD Unrelated method in @ExtAtClass."
                "    y = x;"
                "end"
            ], newline), fullfile(atDir, "otherAtMethod.m"));

            % 2. Shadowed same-name functions in dirA vs dirB
            writeText(strjoin([
                "function y = shadowedExt(x)"
                "%SHADOWEDEXT Version A documentation."
                "y = x + 1;"
                "end"
            ], newline), fullfile(dirA, "shadowedExt.m"));

            writeText(strjoin([
                "function y = shadowedExt(x)"
                "%SHADOWEDEXT Version B documentation."
                "y = x + 2;"
                "end"
            ], newline), fullfile(dirB, "shadowedExt.m"));

            % 3. Oversized help with non-BMP UTF-16 surrogate pairs (😀) near 4096 boundary
            longLine = "% " + join(repmat("😀abcdef", 1, 20), "");
            manyLines = repmat(longLine, 35, 1);
            bigCode = strjoin([
                "function y = oversizedHelpFn(x)"
                "%OVERSIZEDHELPFN Big doc."
                manyLines
                "y = x;"
                "end"
            ], newline);
            writeText(bigCode, fullfile(dirA, "oversizedHelpFn.m"));

            % Put dirA ahead of dirB on the MATLAB path
            addpath(char(dirB));
            addpath(char(dirA));
            rehash;
            testCase.addTeardown(@() testCase.cleanupTempDirs());
        end
    end

    methods (Access = private)
        function cleanupTempDirs (testCase)
            if strlength(testCase.TempDirA) > 0 && isfolder(testCase.TempDirA)
                rmpath(char(testCase.TempDirA));
                rmdir(char(testCase.TempDirA), "s");
            end
            if strlength(testCase.TempDirB) > 0 && isfolder(testCase.TempDirB)
                rmpath(char(testCase.TempDirB));
                rmdir(char(testCase.TempDirB), "s");
            end
        end
    end

    methods (Test)
        function testPackageFunctionSanitizesHtmlPreservesInequalitiesAndStripsFooter (testCase)
            % Mutate a specific warning ID before calling to prove exact warning restoration on success too
            origAll = warning;
            cleanupRestore = onCleanup(@() warning(origAll)); %#ok<NASGU>
            warning('off', 'MATLAB:singularMatrix');
            expectedWarn = warning;

            res = matlabls.handlers.navigation.getExternalSymbolHelp("extpkg.computeGain", "", "function");
            afterSuccessWarn = warning;
            testCase.verifyEqual(afterSuccessWarn, expectedWarn);

            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyTrue(contains(res.helpText, 'COMPUTEGAIN Compute "gain" & scale for x < 10 using sin.'));
            testCase.verifyTrue(contains(res.helpText, '0 < x && x <= 10'));
            testCase.verifyFalse(contains(res.helpText, '<a '));
            testCase.verifyFalse(contains(res.helpText, '<strong>'));
            testCase.verifyFalse(contains(res.helpText, 'Reference page in Doc Center'));
            testCase.verifyFalse(contains(res.helpText, 'See also'));
        end

        function testBuiltInAndExternalTestCaseMembers (testCase)
            resSin = matlabls.handlers.navigation.getExternalSymbolHelp("sin", "", "builtin");
            testCase.verifyEqual(resSin.status, 'ok');
            testCase.verifyNotEmpty(resSin.helpText);

            resCls = matlabls.handlers.navigation.getExternalSymbolHelp("matlab.unittest.TestCase", "", "class");
            testCase.verifyEqual(resCls.status, 'ok');
            testCase.verifyNotEmpty(resCls.helpText);

            resMethod = matlabls.handlers.navigation.getExternalSymbolHelp( ...
                "matlab.unittest.qualifications.Verifiable.verifyEqual", "", "method");
            testCase.verifyEqual(resMethod.status, 'ok');
            testCase.verifyNotEmpty(resMethod.helpText);
        end

        function testResolvedFsPathSelectsExactShadowedTarget (testCase)
            pathB = char(fullfile(testCase.TempDirB, "shadowedExt.m"));
            resB = matlabls.handlers.navigation.getExternalSymbolHelp("shadowedExt", pathB, "function");
            testCase.verifyEqual(resB.status, 'ok');
            testCase.verifyTrue(contains(resB.helpText, 'Version B documentation'));
            testCase.verifyFalse(contains(resB.helpText, 'Version A documentation'));

            % Verify space-containing Windows path with leading pre-decl license comment, comment-interrupted & quoted
            % multiline `...` header continuations, nested `%{ ... %}` block help (without delimiter leakage),
            % internal blank line & `%%`, and `Copyright` cutoff (Re-audit Medium #2 & Low #4/#6)
            spacedDir = fullfile(testCase.TempDirB, "Dir With Spaces");
            mkdir(spacedDir);
            spacedPath = char(fullfile(spacedDir, "shadowedExt.m"));
            blockOpen = "%" + "{";
            blockClose = "%" + "}";
            writeText(strjoin([
                "% Leading file header before function (must NOT replace post-header help)"
                "function y = shadowedExt( ... % first continuation with '...' in comment"
                "    % intermediate comment-only line inside continued header"
                ""
                "    x)"
                blockOpen
                "SHADOWEDEXT Version Spaced block documentation."
                blockOpen
                "Nested block interior line (delimiters must not leak)."
                blockClose
                ""
                "%% Internal section text preserved inside block comment"
                "Details line before copyright."
                "Copyright 2026 Should Stop Here"
                "Trailing line after copyright must be omitted."
                blockClose
                "y = ('...' ~= """") + x + 3;"
                "end"
            ], newline), spacedPath);
            resSpaced = matlabls.handlers.navigation.getExternalSymbolHelp("shadowedExt", spacedPath, "function");
            testCase.verifyEqual(resSpaced.status, 'ok');
            testCase.verifyTrue(contains(resSpaced.helpText, 'SHADOWEDEXT Version Spaced block documentation.'));
            testCase.verifyTrue(contains(resSpaced.helpText, 'Nested block interior line (delimiters must not leak).'));
            testCase.verifyTrue(contains(resSpaced.helpText, '%% Internal section text preserved inside block comment'));
            testCase.verifyTrue(contains(resSpaced.helpText, 'Details line before copyright.'));
            testCase.verifyFalse(contains(resSpaced.helpText, blockOpen));
            testCase.verifyFalse(contains(resSpaced.helpText, blockClose));
            testCase.verifyFalse(contains(resSpaced.helpText, 'Leading file header before function'));
            testCase.verifyFalse(contains(resSpaced.helpText, 'Copyright 2026'));
            testCase.verifyFalse(contains(resSpaced.helpText, 'Trailing line after copyright'));
            testCase.verifyFalse(contains(resSpaced.helpText, 'Showing help for'));

            % Force spaced shadowed fallback on:
            % (a) successful pre-header plain-% help with `% Copyright` cutoff (Re-audit Low #3),
            % (b) successful pre-header nested `%{ ... %}` fallback (Re-audit Low #4/#6), and
            % (c) shadowed space-containing plain script (Re-audit Low #6)!
            spacedPlainPrePath = char(fullfile(spacedDir, "shadowedPlainPre.m"));
            writeText(strjoin([
                "function y = shadowedPlainPre(x)"
                "%SHADOWEDPLAINPRE On-path version."
                "y = x;"
                "end"
            ], newline), fullfile(testCase.TempDirA, "shadowedPlainPre.m"));
            writeText(strjoin([
                "% Pre-header summary before plain copyright."
                "% Copyright 2026 Example Corp."
                "% License prose after plain copyright must be omitted."
                "function y = shadowedPlainPre(x)"
                "y = x + 10;"
                "end"
            ], newline), spacedPlainPrePath);
            rehash;
            resPlainPre = matlabls.handlers.navigation.getExternalSymbolHelp("shadowedPlainPre", spacedPlainPrePath, "function");
            testCase.verifyEqual(resPlainPre.status, 'ok');
            testCase.verifyTrue(contains(resPlainPre.helpText, 'Pre-header summary before plain copyright.'));
            testCase.verifyFalse(contains(resPlainPre.helpText, 'Copyright 2026'));
            testCase.verifyFalse(contains(resPlainPre.helpText, 'License prose after plain copyright'));
            testCase.verifyFalse(contains(resPlainPre.helpText, 'On-path version'));

            spacedBlockPrePath = char(fullfile(spacedDir, "shadowedBlockPre.m"));
            writeText(strjoin([
                "function y = shadowedBlockPre(x)"
                "%SHADOWEDBLOCKPRE On-path version."
                "y = x;"
                "end"
            ], newline), fullfile(testCase.TempDirA, "shadowedBlockPre.m"));
            writeText(strjoin([
                blockOpen
                "Pre-header outer block line."
                blockOpen
                "Pre-header inner nested line."
                blockClose
                blockClose
                "function y = shadowedBlockPre(x)"
                "y = x + 20;"
                "end"
            ], newline), spacedBlockPrePath);
            rehash;
            resBlockPre = matlabls.handlers.navigation.getExternalSymbolHelp("shadowedBlockPre", spacedBlockPrePath, "function");
            testCase.verifyEqual(resBlockPre.status, 'ok');
            testCase.verifyTrue(contains(resBlockPre.helpText, 'Pre-header outer block line.'));
            testCase.verifyTrue(contains(resBlockPre.helpText, 'Pre-header inner nested line.'));
            testCase.verifyFalse(contains(resBlockPre.helpText, blockOpen));
            testCase.verifyFalse(contains(resBlockPre.helpText, blockClose));

            spacedScriptPath = char(fullfile(spacedDir, "extScript.m"));
            writeText(strjoin([
                "%EXTSCRIPT Shadowed spaced script documentation."
                "% Copyright 2026 Stop Here"
                "% License tail omitted."
                "xSpaced = 99;"
            ], newline), spacedScriptPath);
            resSpacedScript = matlabls.handlers.navigation.getExternalSymbolHelp("extScript", spacedScriptPath, "script");
            testCase.verifyEqual(resSpacedScript.status, 'ok');
            testCase.verifyTrue(contains(resSpacedScript.helpText, 'Shadowed spaced script documentation.'));
            testCase.verifyFalse(contains(resSpacedScript.helpText, 'External initialization script help'));
            testCase.verifyFalse(contains(resSpacedScript.helpText, 'Copyright 2026'));
            testCase.verifyFalse(contains(resSpacedScript.helpText, 'License tail omitted'));
        end

        function testScriptPropertiesEventsSlashFallbackAndSameDirAntiShadowing (testCase)
            % 1. Plain external script
            scriptPath = char(fullfile(testCase.TempDirA, "extScript.m"));
            resScript = matlabls.handlers.navigation.getExternalSymbolHelp("extScript", scriptPath, "script");
            testCase.verifyEqual(resScript.status, 'ok');
            testCase.verifyTrue(contains(resScript.helpText, 'EXTSCRIPT External initialization script help.'));

            % 2. Property, event, and Class/member slash form
            clsPath = char(fullfile(testCase.TempDirA, "ExtSignalClass.m"));
            resProp = matlabls.handlers.navigation.getExternalSymbolHelp("ExtSignalClass.SampleRate", clsPath, "property");
            testCase.verifyEqual(resProp.status, 'ok');
            testCase.verifyTrue(contains(resProp.helpText, 'SampleRate property documentation.'));

            resEvt = matlabls.handlers.navigation.getExternalSymbolHelp("ExtSignalClass.FrameReady", clsPath, "event");
            testCase.verifyEqual(resEvt.status, 'ok');
            testCase.verifyTrue(contains(resEvt.helpText, 'FrameReady event documentation.'));

            resSlash = matlabls.handlers.navigation.getExternalSymbolHelp("ExtSignalClass/stepMethod", clsPath, "method");
            testCase.verifyEqual(resSlash.status, 'ok');
            testCase.verifyTrue(contains(resSlash.helpText, 'STEPMETHOD Step method documentation.'));

            % 3. Valid @ExtAtClass classdef <-> external method file pair succeeds
            atClassPath = char(fullfile(testCase.TempDirA, "@ExtAtClass", "ExtAtClass.m"));
            atMethodPath = char(fullfile(testCase.TempDirA, "@ExtAtClass", "atStep.m"));
            resAtFromClass = matlabls.handlers.navigation.getExternalSymbolHelp("ExtAtClass.atStep", atClassPath, "method");
            testCase.verifyEqual(resAtFromClass.status, 'ok');
            testCase.verifyTrue(contains(resAtFromClass.helpText, 'Concrete @ExtAtClass/atStep.m documentation'));

            resAtFromMethod = matlabls.handlers.navigation.getExternalSymbolHelp("ExtAtClass.atStep", atMethodPath, "method");
            testCase.verifyEqual(resAtFromMethod.status, 'ok');
            testCase.verifyTrue(contains(resAtFromMethod.helpText, 'Concrete @ExtAtClass/atStep.m documentation'));

            % 4. Unrelated file in SAME ordinary directory (or unrelated method file in @ExtAtClass) fails closed (High #2)
            unrelatedSameDirPath = char(fullfile(testCase.TempDirA, "UnrelatedSameDir.m"));
            resRejectedSameDir = matlabls.handlers.navigation.getExternalSymbolHelp( ...
                "ExtSignalClass.stepMethod", unrelatedSameDirPath, "method");
            testCase.verifyEqual(resRejectedSameDir.status, 'ok');
            testCase.verifyEmpty(resRejectedSameDir.helpText);

            otherAtMethodPath = char(fullfile(testCase.TempDirA, "@ExtAtClass", "otherAtMethod.m"));
            resRejectedOtherAt = matlabls.handlers.navigation.getExternalSymbolHelp( ...
                "ExtAtClass.atStep", otherAtMethodPath, "method");
            testCase.verifyEqual(resRejectedOtherAt.status, 'ok');
            testCase.verifyEmpty(resRejectedOtherAt.helpText);
        end

        function testMissingSymbolRejectsNotFoundProseAndPreservesExactWarningState (testCase)
            warnBefore = warning;
            resMissing = matlabls.handlers.navigation.getExternalSymbolHelp("NoSuchMatlabSymbol_99887766", "", "function");
            warnAfterMissing = warning;

            testCase.verifyEqual(resMissing.status, 'not_found');
            testCase.verifyEqual(warnAfterMissing, warnBefore);

            resInvalid = matlabls.handlers.navigation.getExternalSymbolHelp("", "", "function");
            warnAfterInvalid = warning;
            testCase.verifyEqual(resInvalid.status, 'not_found');
            testCase.verifyEqual(warnAfterInvalid, warnBefore);

            % Exercise thrown-exception `catch ME` path AFTER `warning('off', 'all')` and verify exact warning restoration!
            errHookDir = char(fullfile(testCase.TempDirB, "throw_help_hook"));
            mkdir(errHookDir);
            writeText(strjoin([
                "function varargout = help(varargin)" %#ok<STOUT>
                "error('test:SimulatedHelpError', 'Simulated help exception');"
                "end"
            ], newline), fullfile(errHookDir, "help.m"));

            origWarnFull = warning;
            cleanupOrigWarn = onCleanup(@() warning(origWarnFull)); %#ok<NASGU>
            warning('off', 'MATLAB:singularMatrix');
            customWarnBeforeThrow = warning;

            addpath(errHookDir, '-begin');
            cleanupHookPath = onCleanup(@() rmpath(errHookDir));
            rehash;
            resThrown = matlabls.handlers.navigation.getExternalSymbolHelp("sin", "", "builtin");
            delete(cleanupHookPath);
            rehash;

            warnAfterThrow = warning;
            testCase.verifyEqual(resThrown.status, 'error');
            testCase.verifyTrue(contains(resThrown.errorInfo, 'Simulated help exception'));
            testCase.verifyEqual(warnAfterThrow, customWarnBeforeThrow);
        end

        function testTruncatesOversizedHelpSafelyWithoutSplittingSurrogates (testCase)
            pathBig = char(fullfile(testCase.TempDirA, "oversizedHelpFn.m"));
            resBig = matlabls.handlers.navigation.getExternalSymbolHelp("oversizedHelpFn", pathBig, "function");
            testCase.verifyEqual(resBig.status, 'ok');
            testCase.verifyTrue(resBig.truncated);
            testCase.verifyLessThanOrEqual(numel(resBig.helpText), 4096);

            codes = double(resBig.helpText);
            idx = 1;
            while idx <= numel(codes)
                c = codes(idx);
                if c >= hex2dec('D800') && c <= hex2dec('DBFF')
                    testCase.verifyLessThan(idx, numel(codes));
                    nextC = codes(idx + 1);
                    testCase.verifyTrue(nextC >= hex2dec('DC00') && nextC <= hex2dec('DFFF'));
                    idx = idx + 2;
                else
                    testCase.verifyFalse(c >= hex2dec('DC00') && c <= hex2dec('DFFF'));
                    idx = idx + 1;
                end
            end
        end
    end
end

function writeText (text, filePath)
    fid = fopen(filePath, 'w', 'n', 'UTF-8');
    assert(fid ~= -1, 'Unable to open file for writing: %s', filePath);
    cleanupObj = onCleanup(@() fclose(fid));
    fprintf(fid, '%s\n', text);
end
