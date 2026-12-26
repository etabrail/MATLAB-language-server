% Copyright 2026 The MathWorks, Inc.
classdef tReadPackagedCode < matlab.unittest.TestCase
    properties (Access = private)
        TempDir (1, :) char = ''
    end

    methods (TestClassSetup)
        function setup (testCase)
            matlabDir = fullfile(fileparts(mfilename('fullpath')), '..', '..', '..', '..', '..', 'matlab');
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            testCase.TempDir = tempname;
            mkdir(testCase.TempDir);
            testCase.addTeardown(@() rmdir(testCase.TempDir, 's'));
        end
    end

    methods (Test)
        function testReturnsCodeWhichMentionsTheIdentifier (testCase)
            sourcePath = fullfile(testCase.TempDir, 'source.m');
            fid = fopen(sourcePath, 'w');
            fprintf(fid, 'result = helper(2);\nhelperTwo = 1;\n');
            fclose(fid);
            livePath = fullfile(testCase.TempDir, 'live.mlx');
            matlab.internal.liveeditor.openAndSave(sourcePath, livePath);
            brokenPath = fullfile(testCase.TempDir, 'broken.mlapp');
            copyfile(sourcePath, brokenPath);

            found = matlabls.handlers.indexing.readPackagedCode({livePath, brokenPath}, 'helper');
            testCase.verifyEqual(found{1}.filePath, livePath);
            testCase.verifySubstring(found{1}.code, 'result = helper(2);');
            testCase.verifyNotEmpty(found{2}.errorInfo);

            % a longer identifier which contains the name is no mention
            other = matlabls.handlers.indexing.readPackagedCode(livePath, 'helperT');
            testCase.verifyFalse(isfield(other{1}, 'code'));
        end
    end
end
