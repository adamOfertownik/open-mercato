import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  BACKOFFICE_RETURN_TO_PREFIX,
  resolveBackofficeReturnTo,
} from '@open-mercato/shared/lib/navigation/returnTo'
import { StatusSettings } from '../../../components/StatusSettings'
import { TaxRatesSettings } from '../../../components/TaxRatesSettings'
import { DocumentNumberSettings } from '../../../components/DocumentNumberSettings'
import { OrderEditingSettings } from '../../../components/OrderEditingSettings'
import { ShippingMethodsSettings } from '../../../components/ShippingMethodsSettings'
import { PaymentMethodsSettings } from '../../../components/PaymentMethodsSettings'
import { AdjustmentKindSettings } from '../../../components/AdjustmentKindSettings'

export default async function SalesConfigurationPage({
  searchParams,
}: {
  searchParams?: { returnTo?: string | string[] }
}) {
  const { translate } = await resolveTranslations()
  const rawReturnTo = typeof searchParams?.returnTo === 'string' && searchParams.returnTo.trim().length
    ? searchParams.returnTo
    : null
  const returnTo = rawReturnTo ? resolveBackofficeReturnTo(rawReturnTo, BACKOFFICE_RETURN_TO_PREFIX) : null

  return (
    <Page>
      <PageBody className="space-y-8">
        {returnTo ? (
          <Button asChild variant="outline" size="sm">
            <Link href={returnTo}>
              {translate('common.back', 'Back')}
            </Link>
          </Button>
        ) : null}
        <StatusSettings />
        <AdjustmentKindSettings />
        <ShippingMethodsSettings />
        <PaymentMethodsSettings />
        <TaxRatesSettings />
        <OrderEditingSettings />
        <DocumentNumberSettings />
      </PageBody>
    </Page>
  )
}
