import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cr from 'aws-cdk-lib/custom-resources';

export interface InitialUserProps {
  /**
   * The Cognito user pool to create the admin user in.
   */
  readonly userPool: cognito.IUserPool;

  /**
   * Cognito username. Defaults to `michshap`.
   */
  readonly username?: string;

  /**
   * Temporary password set on the admin user. The user is prompted to
   * reset it on first login. Required — must be supplied by the caller
   * (typically via a NoEcho CloudFormation parameter so the value
   * never lands in source control or CloudFormation metadata).
   */
  readonly temporaryPassword: string;

  /**
   * Email address for the initial admin user. Required because the user
   * pool schema marks `email` as a mandatory attribute.
   */
  readonly email?: string;
}

/**
 * Creates the initial admin user in a Cognito user pool via an
 * `AwsCustomResource` that calls `AdminCreateUser`.
 *
 * `MessageAction: SUPPRESS` is used so Cognito does not attempt to send
 * the temporary password by email (we deploy this non-interactively).
 * `UsernameExistsException` is swallowed so re-deploys and stack updates
 * are idempotent.
 *
 * On stack deletion the user is removed via `AdminDeleteUser`; missing
 * users are tolerated so the construct doesn't block teardown.
 *
 * _Requirement 7.4_: an initial admin user is created for first-run access.
 */
export class InitialUser extends Construct {
  constructor(scope: Construct, id: string, props: InitialUserProps) {
    super(scope, id);

    const username = props.username ?? 'michshap';
    const temporaryPassword = props.temporaryPassword;

    const userAttributes: Array<{ Name: string; Value: string }> = [];
    const email = props.email ?? `${username}@example.com`;
    userAttributes.push({ Name: 'email', Value: email });
    userAttributes.push({ Name: 'email_verified', Value: 'true' });

    new cr.AwsCustomResource(this, 'CreateInitialUser', {
      resourceType: 'Custom::CognitoInitialUser',
      onCreate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'adminCreateUser',
        parameters: {
          UserPoolId: props.userPool.userPoolId,
          Username: username,
          TemporaryPassword: temporaryPassword,
          MessageAction: 'SUPPRESS',
          UserAttributes: userAttributes,
        },
        physicalResourceId: cr.PhysicalResourceId.of(
          `${props.userPool.userPoolId}-${username}`,
        ),
        ignoreErrorCodesMatching: 'UsernameExistsException',
      },
      onDelete: {
        service: 'CognitoIdentityServiceProvider',
        action: 'adminDeleteUser',
        parameters: {
          UserPoolId: props.userPool.userPoolId,
          Username: username,
        },
        ignoreErrorCodesMatching: 'UserNotFoundException',
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'cognito-idp:AdminCreateUser',
            'cognito-idp:AdminDeleteUser',
          ],
          resources: [props.userPool.userPoolArn],
        }),
      ]),
    });
  }
}
