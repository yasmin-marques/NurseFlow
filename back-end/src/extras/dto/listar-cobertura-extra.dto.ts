import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsIn, IsNotEmpty, IsString, Matches } from 'class-validator';
import { ExtraOpcao } from '../extras.schema';

export class ListarCoberturaExtraDto {
  @ApiProperty({ example: '2027-03-25' })
  @IsNotEmpty()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  data: string;

  @ApiProperty({ description: 'ID do setor' })
  @IsNotEmpty()
  @IsString()
  setorId: string;

  @ApiProperty({ enum: ['enfermeiro', 'tecnico'] })
  @IsIn(['enfermeiro', 'tecnico'])
  funcao: 'enfermeiro' | 'tecnico';

  @ApiProperty({ enum: ExtraOpcao })
  @IsEnum(ExtraOpcao)
  opcao: ExtraOpcao;
}
