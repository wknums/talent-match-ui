using FluentAssertions;

namespace TalentMatch.Application.Tests;

public sealed class AuthorizationAmendmentFixtureTests
{
    [Fact]
    public void SharedFixture_LoadsBaselineAndSymbolicAmendmentWithoutLiveInputs()
    {
        var fixture = TestFixtureLoader.LoadAuthorizationParityFixture();
        fixture.GetProperty("schemaVersion").GetInt32().Should().Be(1);
        fixture.GetProperty("cases").GetArrayLength().Should().BeGreaterThan(10);
        var amendment = fixture.GetProperty("administrationAmendment");
        amendment.GetProperty("capabilityInventoryVersion").GetString().Should().Be("admin-capabilities-v1");
        amendment.GetProperty("capabilities").GetArrayLength().Should().Be(20);
        amendment.GetProperty("cases").GetArrayLength().Should().Be(24);
        amendment.GetProperty("cases").EnumerateArray()
            .Select(item => item.GetProperty("id").GetString()).Distinct().Should().HaveCount(24);
        amendment.GetProperty("configurations").GetProperty("pendingIndividualRollback")
            .GetProperty("productionAuthorityGranted").GetBoolean().Should().BeFalse();
    }
}
