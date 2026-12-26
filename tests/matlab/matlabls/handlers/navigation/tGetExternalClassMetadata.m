% Copyright 2026 The MathWorks, Inc.
classdef tGetExternalClassMetadata < matlab.unittest.TestCase
    properties (Access = private)
        TempDir (1, 1) string = ""
        AddedMatlabPath (1, 1) logical = false
    end

    methods (TestClassSetup)
        function setupPaths (testCase)
            matlabDir = fullfile(fileparts(mfilename("fullpath")), "..", "..", "..", "..", "..", "matlab");
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            tempDir = string(tempname);
            mkdir(tempDir);
            testCase.TempDir = tempDir;

            % Create a custom external intermediary subclassing matlab.unittest.TestCase
            customBaseCode = strjoin([
                "classdef (Abstract) CustomTestBase < matlab.unittest.TestCase"
                "    properties (Abstract)"
                "        ConfigName"
                "    end"
                "    methods (Abstract)"
                "        runCheck(testCase)"
                "    end"
                "    methods (Sealed, Access = {?matlab.unittest.TestCase})"
                "        function sealedHelper(testCase)"
                "        end"
                "    end"
                "end"
            ], newline);
            writeText(customBaseCode, fullfile(tempDir, "CustomTestBase.m"));

            % Create a Sealed class (AllowedSubclasses = {})
            sealedCode = strjoin([
                "classdef (AllowedSubclasses = {}) SealedMetaFixture < handle"
                "end"
            ], newline);
            writeText(sealedCode, fullfile(tempDir, "SealedMetaFixture.m"));

            % Create an AllowedSubclasses-restricted class
            restrictedCode = strjoin([
                "classdef (AllowedSubclasses = ?CustomTestBase) RestrictedMetaFixture < handle"
                "end"
            ], newline);
            writeText(restrictedCode, fullfile(tempDir, "RestrictedMetaFixture.m"));

            addpath(char(tempDir));
            rehash;
            testCase.addTeardown(@() testCase.cleanupTempDir());
        end
    end

    methods (Access = private)
        function cleanupTempDir (testCase)
            if strlength(testCase.TempDir) > 0 && isfolder(testCase.TempDir)
                rmpath(char(testCase.TempDir));
                rmdir(char(testCase.TempDir), "s");
            end
        end
    end

    methods (Test)
        function testBuiltInTestCaseMetadata (testCase)
            res = matlabls.handlers.navigation.getExternalClassMetadata("matlab.unittest.TestCase");
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyEqual(res.name, 'matlab.unittest.TestCase');
            testCase.verifyFalse(res.isSealed);
            testCase.verifyTrue(any(strcmp(res.transitiveSuperclasses, 'handle')));
        end

        function testExternalIntermediaryInheritsTestCaseAndAbstractMembers (testCase)
            res = matlabls.handlers.navigation.getExternalClassMetadata("CustomTestBase");
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyEqual(res.name, 'CustomTestBase');
            testCase.verifyTrue(res.isAbstract);
            testCase.verifyFalse(res.isSealed);
            testCase.verifyTrue(any(strcmp(res.directSuperclasses, 'matlab.unittest.TestCase')));
            testCase.verifyTrue(any(strcmp(res.transitiveSuperclasses, 'matlab.unittest.TestCase')));
            testCase.verifyTrue(any(strcmp(res.transitiveSuperclasses, 'handle')));
            testCase.verifyTrue(any(strcmp(res.abstractMethods, 'runCheck')));
            testCase.verifyTrue(any(strcmp(res.abstractProperties, 'ConfigName')));

            idx = find(cellfun(@(m) strcmp(m.name, 'sealedHelper'), res.methods), 1);
            testCase.verifyNotEmpty(idx);
            mInfo = res.methods{idx};
            testCase.verifyTrue(mInfo.isSealed);
            testCase.verifyEqual(mInfo.accessKind, 'access_list');
            testCase.verifyTrue(any(strcmp(mInfo.allowedClasses, 'matlab.unittest.TestCase')));
        end

        function testAllowedSubclassesEmptyMapsToSealed (testCase)
            res = matlabls.handlers.navigation.getExternalClassMetadata("SealedMetaFixture");
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyTrue(res.isSealed);
        end

        function testAllowedSubclassesRestrictedFlag (testCase)
            res = matlabls.handlers.navigation.getExternalClassMetadata("RestrictedMetaFixture");
            testCase.verifyEqual(res.status, 'ok');
            testCase.verifyFalse(res.isSealed);
            testCase.verifyTrue(res.restrictsSubclassing);
        end

        function testMissingClassReturnsNotFound (testCase)
            res = matlabls.handlers.navigation.getExternalClassMetadata("NoSuchClassXYZ_987654");
            testCase.verifyEqual(res.status, 'not_found');
        end
    end
end

function writeText (text, filePath)
    fid = fopen(filePath, 'w', 'n', 'UTF-8');
    assert(fid ~= -1, 'Unable to open file for writing: %s', filePath);
    cleanupObj = onCleanup(@() fclose(fid));
    fprintf(fid, '%s\n', text);
end
